// ForkQA demo shop: tiny Node + node:sqlite store with 6 planted bugs (see BUGS.md).
import http from "node:http";
import { DatabaseSync } from "node:sqlite";

const port = +(process.env.PORT || 3000);
const db = new DatabaseSync(process.env.DB_PATH || "shop.db");
db.exec(`
  CREATE TABLE IF NOT EXISTS products(id INTEGER PRIMARY KEY, name TEXT, price INTEGER, emoji TEXT, blurb TEXT);
  CREATE TABLE IF NOT EXISTS cart_items(id INTEGER PRIMARY KEY, product_id INTEGER, qty INTEGER);
  CREATE TABLE IF NOT EXISTS reviews(id INTEGER PRIMARY KEY, product_id INTEGER, name TEXT, body TEXT);
  CREATE TABLE IF NOT EXISTS orders(id INTEGER PRIMARY KEY, total INTEGER, created_at TEXT);
`);
if (db.prepare("SELECT count(*) c FROM products").get().c === 0) {
  const ins = db.prepare("INSERT INTO products(name,price,emoji,blurb) VALUES (?,?,?,?)");
  ins.run("Cocoa Mug", 18, "#92400e", "A hefty stoneware mug for winter mornings.");
  ins.run("Wool Socks", 12, "#1d4ed8", "Merino socks that survive a whole ski week.");
  ins.run("Pine Candle", 24, "#15803d", "Smells like a forest after snow.");
  db.prepare("INSERT INTO reviews(product_id,name,body) VALUES (1,'Dana','Keeps my cocoa hot.')").run();
}

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const money = (n) => "$" + Number(n).toFixed(2);

const css = `
  *{box-sizing:border-box} body{margin:0;font-family:system-ui,sans-serif;color:#1f2933;background:#f7f7f2}
  header{display:flex;gap:16px;align-items:center;padding:14px 20px;background:#14532d;color:#fff}
  header a{color:#fff;text-decoration:none;font-weight:600} header .logo{font-size:20px;margin-right:auto}
  main{max-width:880px;margin:0 auto;padding:20px}
  .grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(200px,1fr));gap:16px}
  .card{background:#fff;border-radius:12px;padding:16px;box-shadow:0 1px 3px #0002}
  .card a{color:#14532d;font-weight:600}
  .emoji{width:56px;height:56px;border-radius:14px;display:grid;place-items:center;color:#fff;font-size:26px;font-weight:800;margin-bottom:8px} .price{color:#14532d;font-weight:700}
  button{background:#14532d;color:#fff;border:0;border-radius:8px;padding:10px 16px;font-size:15px;cursor:pointer}
  button.ghost{background:#7f1d1d}
  input,textarea{font:inherit;padding:8px;border:1px solid #6b7280;border-radius:6px}
  label{display:block;font-weight:600;margin:8px 0 4px}
  footer{max-width:880px;margin:20px auto;padding:20px;color:#374151;display:flex;gap:16px}
  footer a{color:#14532d}
  .checkout-bar{display:flex;justify-content:space-between;align-items:center;width:620px;margin-top:16px;padding:16px;background:#fff;border-radius:12px;box-shadow:0 1px 3px #0002}
  .row{display:flex;justify-content:space-between;align-items:center;gap:12px;padding:10px 0;border-bottom:1px solid #e5e7eb}
  .qty{display:inline-flex;align-items:center;gap:8px;margin-left:8px}.qty-btn{padding:2px 10px;font-weight:700}
  .later-btn{background:#e5e7eb;color:#1f2933;padding:6px 9px;line-height:0}
  .review{border-left:3px solid #14532d;padding:4px 10px;margin:8px 0;background:#fff}
`;

// The quantity buttons on /cart are JS-only: no <form>, they call a fetch endpoint and reload.
const SCRIPT = `<script>
document.addEventListener("click", async (e) => {
  const b = e.target.closest(".qty-btn");
  if (!b) return;
  const r = await fetch("/api/cart/" + b.dataset.id + "/qty", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ delta: Number(b.dataset.delta) }) });
  if (r.ok) location.reload();
});
document.addEventListener("click", async (e) => {
  const b = e.target.closest(".later-btn");
  if (!b) return;
  const r = await fetch("/api/saved/" + b.dataset.id, { method: "POST" });
  if (r.ok) location.reload();
});
</script>`;

function layout(title, body) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)} · Pinewood Shop</title><style>${css}</style></head>
<body><header><a class="logo" href="/">Pinewood</a><a href="/">Shop</a><a href="/cart">Cart</a></header><main>${body}</main>
<footer><a href="/about">About us</a><a href="/shiping">Shipping info</a></footer>${SCRIPT}</body></html>`;
}

function home() {
  const products = db.prepare("SELECT * FROM products").all();
  return layout("Shop", `<h1>Winter essentials</h1>
  <form method="GET" action="/search" style="margin-bottom:16px"><input type="search" name="q"> <button>Search</button></form>
  <div class="grid">${products.map((p) => `<div class="card"><div class="emoji" aria-hidden="true" style="background:${p.emoji}">${esc(p.name[0])}</div><a href="/product/${p.id}">${esc(p.name)}</a><p class="price">${money(p.price)}</p><button type="button" class="later-btn" data-id="${p.id}"><svg aria-hidden="true" focusable="false" width="16" height="16" viewBox="0 0 16 16"><path d="M3 2h10v12l-5-3-5 3V2z" fill="currentColor"/></svg></button></div>`).join("")}</div>`);
}

function product(id, error = "") {
  const p = db.prepare("SELECT * FROM products WHERE id=?").get(id);
  if (!p) return null;
  const reviews = db.prepare("SELECT * FROM reviews WHERE product_id=? ORDER BY id").all(id);
  return layout(p.name, `<div class="card"><div class="emoji" aria-hidden="true" style="background:${p.emoji}">${esc(p.name[0])}</div><h1>${esc(p.name)}</h1><p>${esc(p.blurb)}</p><p class="price">${money(p.price)}</p>
  <form method="POST" action="/cart/add/${p.id}"><label for="qty">Quantity</label><input id="qty" type="number" name="qty" value="1"> <button>Add to cart</button></form></div>
  <h2>Reviews</h2>${reviews.map((r) => `<div class="review"><strong>${r.name}</strong>: ${esc(r.body)}</div>`).join("")}
  ${error ? `<p role="alert" style="color:#7f1d1d">${esc(error)}</p>` : ""}
  <form method="POST" action="/product/${p.id}/review" class="card"><label for="name">Your name</label><input id="name" name="name"><label for="body">Review</label><textarea id="body" name="body"></textarea><p><button>Post review</button></p></form>`);
}

function cart() {
  const items = db.prepare("SELECT c.id, c.qty, p.name, p.price FROM cart_items c JOIN products p ON p.id=c.product_id ORDER BY c.id").all();
  const total = items.reduce((s, i) => s + i.qty * i.price, 0);
  const rows = items.map((i) => `<div class="row"><span>${esc(i.name)} <span class="qty"><button type="button" class="qty-btn" aria-label="Decrease quantity of ${esc(i.name)}" data-id="${i.id}" data-delta="-1">−</button> ${i.qty} <button type="button" class="qty-btn" aria-label="Increase quantity of ${esc(i.name)}" data-id="${i.id}" data-delta="1">+</button></span></span><span>${money(i.qty * i.price)}</span><form method="POST" action="/cart/delete/${i.id}"><button class="ghost">Remove</button></form></div>`).join("");
  return layout("Cart", `<h1>Your cart</h1>${rows || "<p>Your cart is empty.</p>"}
  <div class="checkout-bar"><span>Total <strong>${money(total)}</strong></span><form method="POST" action="/checkout"><button>Checkout</button></form></div>`);
}

const send = (res, code, html) => { res.writeHead(code, { "content-type": "text/html; charset=utf-8" }); res.end(html); };
const redirect = (res, to) => { res.writeHead(303, { location: to }); res.end(); };

http.createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    try {
      const url = new URL(req.url, "http://x");
      const form = new URLSearchParams(body);
      let m;
      if (req.method === "GET" && url.pathname === "/") return send(res, 200, home());
      if (req.method === "GET" && url.pathname === "/about") return send(res, 200, layout("About", "<h1>About us</h1><p>Three friends, one tiny cabin, very warm socks.</p>"));
      if (req.method === "GET" && url.pathname === "/shipping") return send(res, 200, layout("Shipping", "<h1>Shipping info</h1><p>Orders ship in 2–4 business days. Free shipping over $50.</p>"));
      if (req.method === "GET" && url.pathname === "/search") {
        const q = url.searchParams.get("q") || "";
        const hits = db.prepare("SELECT * FROM products WHERE name LIKE ?").all("%" + q + "%");
        const list = hits.map((p) => `<p><a href="/product/${p.id}">${esc(p.name)}</a></p>`).join("");
        return send(res, 200, layout("Search", `<h1>Results for “${esc(q)}”</h1>${list || "<p>No products found.</p>"}`));
      }
      if (req.method === "GET" && (m = url.pathname.match(/^\/product\/(\d+)$/))) {
        const html = product(+m[1]);
        return html ? send(res, 200, html) : send(res, 404, layout("Not found", "<h1>Not found</h1>"));
      }
      if (req.method === "POST" && (m = url.pathname.match(/^\/product\/(\d+)\/review$/))) {
        const name = (form.get("name") || "").trim(), text = (form.get("body") || "").trim();
        if (!name || !text) return send(res, 200, product(+m[1], "Please enter your name and a review."));
        db.prepare("INSERT INTO reviews(product_id,name,body) VALUES (?,?,?)").run(+m[1], name, text);
        return redirect(res, "/product/" + m[1]);
      }
      if (req.method === "POST" && (m = url.pathname.match(/^\/cart\/add\/(\d+)$/))) {
        // BUG 6: quantity is never validated, so an empty quantity is stored as a 0-quantity line.
        db.prepare("INSERT INTO cart_items(product_id,qty) VALUES (?,?)").run(+m[1], Number(form.get("qty")));
        return redirect(res, "/cart");
      }
      if (req.method === "GET" && url.pathname === "/cart") return send(res, 200, cart());
      if (req.method === "POST" && (m = url.pathname.match(/^\/cart\/delete\/(\d+)$/))) {
        const item = db.prepare("SELECT * FROM cart_items WHERE id=?").get(+m[1]);
        db.prepare("DELETE FROM cart_items WHERE id=?").run(+m[1]);
        // BUG 2: re-reads the row it just deleted to build a flash message -> TypeError -> 500.
        const again = db.prepare("SELECT * FROM cart_items WHERE id=?").get(item.id);
        return redirect(res, "/cart?removed=" + again.product_id);
      }
      if (req.method === "POST" && (m = url.pathname.match(/^\/api\/cart\/(\d+)\/qty$/))) {
        const item = db.prepare("SELECT * FROM cart_items WHERE id=?").get(+m[1]);
        const next = item.qty + (JSON.parse(body || "{}").delta || 0);
        if (next <= 0) {
          db.prepare("DELETE FROM cart_items WHERE id=?").run(item.id);
          // BUG 7: decrementing the last unit removes the row, then reads it back -> TypeError -> 500 (JS-only button).
          const left = db.prepare("SELECT qty FROM cart_items WHERE id=?").get(item.id);
          const out = JSON.stringify({ qty: left.qty });
          res.writeHead(200, { "content-type": "application/json" }); return res.end(out);
        }
        db.prepare("UPDATE cart_items SET qty=? WHERE id=?").run(next, item.id);
        res.writeHead(200, { "content-type": "application/json" }); return res.end(JSON.stringify({ qty: next }));
      }
      if (req.method === "POST" && (m = url.pathname.match(/^\/api\/saved\/(\d+)$/))) {
        const p = db.prepare("SELECT id, name FROM products WHERE id=?").get(+m[1]);
        if (!p) { res.writeHead(404, { "content-type": "application/json" }); return res.end("{}"); }
        // BUG 8: the icon-only "save for later" button on each product card crashes with a 500, but only for Wool Socks.
        if (p.name === "Wool Socks") throw new Error("save-for-later is not implemented for Wool Socks");
        res.writeHead(200, { "content-type": "application/json" }); return res.end(JSON.stringify({ saved: p.id }));
      }
      if (req.method === "POST" && url.pathname === "/checkout") {
        const items = db.prepare("SELECT c.qty, p.price FROM cart_items c JOIN products p ON p.id=c.product_id").all();
        if (!items.length) return send(res, 200, layout("Checkout", "<h1>Your cart is empty</h1><p><a href='/'>Keep shopping</a></p>"));
        const total = items.reduce((s, i) => s + i.qty * i.price, 0);
        db.prepare("INSERT INTO orders(total,created_at) VALUES (?,datetime('now'))").run(total);
        db.exec("DELETE FROM cart_items");
        return send(res, 200, layout("Thanks", `<h1>Thank you!</h1><p>Your order of ${money(total)} is on its way.</p>`));
      }
      send(res, 404, layout("Not found", "<h1>Page not found</h1>"));
    } catch (e) {
      console.error(e);
      send(res, 500, "Internal Server Error");
    }
  });
}).listen(port, () => console.log("Pinewood shop on http://localhost:" + port));
