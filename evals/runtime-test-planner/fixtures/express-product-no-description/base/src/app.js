const express = require('express');
const products = require('./routes/products');
const stockChecks = require('./routes/stock-checks');

const app = express();
app.use(express.json());

app.get('/health', (req, res) => res.json({ ok: true }));
app.use('/api', products);
app.use('/api', stockChecks);

app.listen(3000, () => console.log('catalog-api on 3000'));
