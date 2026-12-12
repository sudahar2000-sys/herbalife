'use strict';

const express = require('express');
const catalyst = require('zcatalyst-sdk-node');

const app = express();
app.use(express.json());

const TABLES = {
  customers: 'Customers',
  products: 'Products',
  transactions: 'Customer_Transactions',
  transactionItems: 'Customer_Transaction_Items',
  payments: 'Customer_Payments',
  shopPurchases: 'Shop_Purchases',
  shopPurchaseItems: 'Shop_Purchase_Items'
};

function escapeSql(val = '') {
  return String(val).replace(/'/g, "''");
}

function getTodayDate() {
  return new Date().toISOString().split('T')[0];
}

// Bootstrap master data (Customers + Products)
app.get('/bootstrap', async (req, res) => {
  try {
    const zcql = catalyst.initialize(req).zcql();
    const [customers, products] = await Promise.all([
      zcql.executeZCQLQuery(`SELECT ROWID, Customer_Name, Phone_Number, Address, Herbalife_ID, Email FROM ${TABLES.customers} LIMIT 0, 500`),
      zcql.executeZCQLQuery(`SELECT ROWID, Category, Product_Name, MRP FROM ${TABLES.products} LIMIT 0, 500`)
    ]);

    res.status(200).json({
      customers: customers.map((r) => r[TABLES.customers]),
      products: products.map((r) => r[TABLES.products])
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message });
  }
});

// Add Customer
app.post('/customers', async (req, res) => {
  try {
    const datastore = catalyst.initialize(req).datastore();
    const { Customer_Name, Phone_Number, Address, Herbalife_ID, Email } = req.body;

    if (!Customer_Name || !Phone_Number) {
      return res.status(400).json({ error: 'Customer_Name and Phone_Number are required' });
    }

    const row = await datastore.table(TABLES.customers).insertRow({
      Customer_Name: Customer_Name.trim(),
      Phone_Number: String(Phone_Number).trim(),
      Address: Address || '',
      Herbalife_ID: Herbalife_ID || '',
      Email: Email || ''
    });

    res.status(201).json({ status: 'success', customer: row });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message });
  }
});

// Add Product
app.post('/products', async (req, res) => {
  try {
    const datastore = catalyst.initialize(req).datastore();
    const { Category, Product_Name, MRP } = req.body;

    if (!Category || !Product_Name || MRP === undefined || MRP === null) {
      return res.status(400).json({ error: 'Category, Product_Name, and MRP are required' });
    }

    const row = await datastore.table(TABLES.products).insertRow({
      Category: Category.trim(),
      Product_Name: Product_Name.trim(),
      MRP: Number(MRP)
    });

    res.status(201).json({ status: 'success', product: row });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message });
  }
});

// Create Customer Transaction (Daily Shake or Product Purchase + Subform items)
app.post('/transactions', async (req, res) => {
  try {
    const appInstance = catalyst.initialize(req);
    const datastore = appInstance.datastore();
    const { Customer_ID, date, Entry_Type, Total_Amount, items = [] } = req.body;

    if (!Customer_ID || !Entry_Type) {
      return res.status(400).json({ error: 'Customer_ID and Entry_Type are required' });
    }

    const txDate = date || getTodayDate();
    const finalTotal =
      Total_Amount !== undefined && Total_Amount !== null && Total_Amount !== ''
        ? Number(Total_Amount)
        : Entry_Type === 'Daily Shake'
          ? 300
          : items.reduce((sum, item) => sum + Number(item.Amount || 0), 0);

    const headerRow = await datastore.table(TABLES.transactions).insertRow({
      Customer_ID: String(Customer_ID),
      date: txDate,
      Entry_Type,
      Total_Amount: finalTotal
    });

    const insertedItems = [];
    if (Entry_Type === 'Product Purchase' && Array.isArray(items) && items.length > 0) {
      const subformRows = items.map((item) => ({
        Transaction_ID: String(headerRow.ROWID),
        Category: item.Category,
        Product_ID: String(item.Product_ID),
        Quantity: Number(item.Quantity || 1),
        Amount: Number(item.Amount || 0)
      }));
      const saved = await datastore.table(TABLES.transactionItems).insertRows(subformRows);
      insertedItems.push(...(Array.isArray(saved) ? saved : [saved]));
    }

    res.status(201).json({ status: 'success', transaction: headerRow, items: insertedItems });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message });
  }
});

// Record Customer Payment ("Amount Paid" form)
app.post('/payments', async (req, res) => {
  try {
    const datastore = catalyst.initialize(req).datastore();
    const { Customer_ID, date, Amount_Paid, Payment_Mode } = req.body;

    if (!Customer_ID || Amount_Paid === undefined || Number(Amount_Paid) <= 0) {
      return res.status(400).json({ error: 'Customer_ID and positive Amount_Paid are required' });
    }

    const row = await datastore.table(TABLES.payments).insertRow({
      Customer_ID: String(Customer_ID),
      date: date || getTodayDate(),
      Amount_Paid: Number(Amount_Paid),
      Payment_Mode: Payment_Mode || 'Cash'
    });

    res.status(201).json({ status: 'success', payment: row });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message });
  }
});

// Customer Dashboard Ledger (Total Billed, Total Paid, Total Balance + Statement)
app.get('/customer-dashboard/:customerId', async (req, res) => {
  try {
    const zcql = catalyst.initialize(req).zcql();
    const cid = escapeSql(req.params.customerId);

    const [txRows, itemRows, payRows, prodRows] = await Promise.all([
      zcql.executeZCQLQuery(`SELECT ROWID, Customer_ID, date, Entry_Type, Total_Amount FROM ${TABLES.transactions} WHERE Customer_ID = '${cid}' ORDER BY date DESC LIMIT 0, 500`),
      zcql.executeZCQLQuery(`SELECT ROWID, Transaction_ID, Category, Product_ID, Quantity, Amount FROM ${TABLES.transactionItems} LIMIT 0, 1000`),
      zcql.executeZCQLQuery(`SELECT ROWID, Customer_ID, date, Amount_Paid, Payment_Mode FROM ${TABLES.payments} WHERE Customer_ID = '${cid}' ORDER BY date DESC LIMIT 0, 500`),
      zcql.executeZCQLQuery(`SELECT ROWID, Product_Name FROM ${TABLES.products} LIMIT 0, 500`)
    ]);

    const productMap = {};
    prodRows.forEach((r) => {
      const p = r[TABLES.products];
      productMap[String(p.ROWID)] = p.Product_Name;
    });

    const itemsByTx = {};
    itemRows.forEach((r) => {
      const it = r[TABLES.transactionItems];
      const key = String(it.Transaction_ID);
      if (!itemsByTx[key]) itemsByTx[key] = [];
      itemsByTx[key].push({
        ...it,
        Product_Name: productMap[String(it.Product_ID)] || it.Product_ID
      });
    });

    const transactions = txRows.map((r) => {
      const t = r[TABLES.transactions];
      return {
        ...t,
        items: itemsByTx[String(t.ROWID)] || []
      };
    });

    const payments = payRows.map((r) => r[TABLES.payments]);

    const totalBilled = transactions.reduce((sum, t) => sum + Number(t.Total_Amount || 0), 0);
    const totalPaid = payments.reduce((sum, p) => sum + Number(p.Amount_Paid || 0), 0);
    const totalBalance = totalBilled - totalPaid;

    res.status(200).json({
      summary: {
        totalBilled,
        totalPaid,
        totalBalance
      },
      transactions,
      payments
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message });
  }
});

// Create Shop Purchase (Header + Subform items)
app.post('/shop-purchases', async (req, res) => {
  try {
    const datastore = catalyst.initialize(req).datastore();
    const { date, Total_Amount, items = [] } = req.body;

    if (!Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ error: 'At least one purchase item is required' });
    }

    const computedTotal = items.reduce((sum, item) => sum + Number(item.Amount || 0), 0);
    const finalTotal =
      Total_Amount !== undefined && Total_Amount !== null && Total_Amount !== ''
        ? Number(Total_Amount)
        : computedTotal;

    const headerRow = await datastore.table(TABLES.shopPurchases).insertRow({
      date: date || getTodayDate(),
      Total_Amount: finalTotal
    });

    const subformRows = items.map((item) => ({
      Purchase_ID: String(headerRow.ROWID),
      Category: item.Category,
      Product_ID: String(item.Product_ID),
      Quantity: Number(item.Quantity || 1),
      Amount: Number(item.Amount || 0)
    }));

    const savedItems = await datastore.table(TABLES.shopPurchaseItems).insertRows(subformRows);

    res.status(201).json({
      status: 'success',
      purchase: headerRow,
      items: Array.isArray(savedItems) ? savedItems : [savedItems]
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message });
  }
});

// Monthly Shop Purchase Dashboard (?month=YYYY-MM or ?month=ALL)
app.get('/purchase-dashboard', async (req, res) => {
  try {
    const zcql = catalyst.initialize(req).zcql();
    const monthFilter = req.query.month || 'ALL';

    const [purchaseRows, itemRows, prodRows] = await Promise.all([
      zcql.executeZCQLQuery(`SELECT ROWID, date, Total_Amount FROM ${TABLES.shopPurchases} ORDER BY date DESC LIMIT 0, 500`),
      zcql.executeZCQLQuery(`SELECT ROWID, Purchase_ID, Category, Product_ID, Quantity, Amount FROM ${TABLES.shopPurchaseItems} LIMIT 0, 1000`),
      zcql.executeZCQLQuery(`SELECT ROWID, Product_Name FROM ${TABLES.products} LIMIT 0, 500`)
    ]);

    const productMap = {};
    prodRows.forEach((r) => {
      const p = r[TABLES.products];
      productMap[String(p.ROWID)] = p.Product_Name;
    });

    const filteredPurchases = purchaseRows
      .map((r) => r[TABLES.shopPurchases])
      .filter((p) => (monthFilter === 'ALL' ? true : String(p.date || '').startsWith(monthFilter)));

    const purchaseMap = {};
    filteredPurchases.forEach((p) => {
      purchaseMap[String(p.ROWID)] = p;
    });

    const categoryTotals = {};
    const rows = [];
    let totalAmount = 0;
    let totalUnits = 0;

    itemRows.forEach((r) => {
      const it = r[TABLES.shopPurchaseItems];
      const header = purchaseMap[String(it.Purchase_ID)];
      if (!header) return;

      const amt = Number(it.Amount || 0);
      const qty = Number(it.Quantity || 0);
      totalAmount += amt;
      totalUnits += qty;

      const cat = it.Category || 'Uncategorized';
      categoryTotals[cat] = (categoryTotals[cat] || 0) + amt;

      rows.push({
        ROWID: it.ROWID,
        date: header.date,
        Category: cat,
        Product_Name: productMap[String(it.Product_ID)] || it.Product_ID,
        Quantity: qty,
        Amount: amt
      });
    });

    res.status(200).json({
      month: monthFilter,
      summary: {
        totalAmount,
        totalUnits,
        categoryTotals
      },
      items: rows
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message });
  }
});

module.exports = app;
