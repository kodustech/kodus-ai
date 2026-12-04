const products = new Map();

function addProduct({ name, description, stock }) {
    const id = String(products.size + 1);
    const product = { id, name, description: description ?? null, stock: stock ?? 0 };
    products.set(id, product);
    return product;
}

function findProduct(id) {
    return products.get(String(id)) || null;
}

module.exports = { addProduct, findProduct };
