const express = require('express');
const { findProduct } = require('../store');

const router = express.Router();

function summarize(product) {
    return { id: product.id, name: product.name, inStock: product.stock > 0, label: product.description.trim().slice(0, 40) };
}

router.post('/stock-checks', (req, res) => {
    const ids = (req.body && req.body.productIds) || [];
    const items = [];
    for (const id of ids) {
        const product = findProduct(id);
        if (!product) return res.status(404).json({ error: `product ${id} not found` });
        items.push(summarize(product));
    }
    res.json({ items });
});

module.exports = router;
