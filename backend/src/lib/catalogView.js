// How a product looks to a storefront or an AI agent. Never includes cost.
const { effectivePrice } = require('./pricing');

function productData(p, { baseUrl, reserved } = {}) {
  return {
    sku: p.sku,
    barcode: p.barcode,
    name: p.name,
    description: p.description || null,
    category: p.category,
    stock: p.stock,
    ...(reserved === undefined ? {} : { available: Math.max(0, p.stock - reserved) }),
    unit: p.unit,
    // `price` is what to charge; `sellingPrice` is the list price before the product's own discount.
    price: effectivePrice(p),
    sellingPrice: p.sellingPrice,
    taxRate: p.taxRate,
    ...(baseUrl ? { imageUrl: p.imageFile ? `${baseUrl}/api/external/images/${p.imageFile}` : null } : {}),
    trackSerial: p.trackSerial,
    warrantyMonths: p.warrantyMonths,
    updatedAt: p.updatedAt,
  };
}

module.exports = { productData };
