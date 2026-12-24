/* =========================================================
   app.js — marketplace logic.
   Site settings and database keys live in config.js
   Log in uses Supabase Auth (Google and Facebook).
   ========================================================= */

/* Cloud mode = shared Supabase database. Local mode = this browser only. */
const CLOUD = Boolean(CONFIG.supabaseUrl && CONFIG.supabaseAnonKey && window.supabase);
const sb = CLOUD
  ? window.supabase.createClient(CONFIG.supabaseUrl, CONFIG.supabaseAnonKey, {
      auth: { flowType: "pkce", detectSessionInUrl: true, persistSession: true, autoRefreshToken: true }
    })
  : null;

// Which log in buttons to show. Override in config.js with authProviders: ["google"]
const PROVIDERS = CONFIG.authProviders || ["google", "facebook"];
const PROVIDER_LABELS = { google: "Google (Gmail)", facebook: "Facebook" };

const KEYS = {
  listings: "sm_local_listings",   // local mode only
  orders: "sm_local_orders",       // local mode only
  cart: "sm_cart3",                // [{id, qty}]
  profile: "sm_profile",
  returnTo: "sm_return"            // page to come back to after logging in
};
const MAX_SIDE = 900;              // photos are shrunk to this many pixels

/* ---------- Small helpers ---------- */
const $ = (id) => document.getElementById(id);

function load(key, fallback) {
  try { return JSON.parse(localStorage.getItem(key)) ?? fallback; }
  catch { return fallback; }
}
function save(key, value) {
  try { localStorage.setItem(key, JSON.stringify(value)); }
  catch { alert("Browser storage is full. Try fewer or smaller photos."); }
}
function uuid() {
  const b = crypto.getRandomValues(new Uint8Array(16));
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = [...b].map(x => x.toString(16).padStart(2, "0")).join("");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}
function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}
function money(n) { return CONFIG.currency + Number(n).toLocaleString(); }
function fillSelect(select, options, placeholder) {
  select.innerHTML = (placeholder ? `<option value="">${esc(placeholder)}</option>` : "") +
    options.map(o => `<option>${esc(o)}</option>`).join("");
}
function emojiFor(category) {
  return { "Food & Snacks": "🍪", "Handmade & Crafts": "🎨", "School Supplies": "✏️", "Books": "📚",
           "Clothing": "👕", "Electronics": "🎧" }[category] || "🛍️";
}
// Only allow photos that come from our own storage (or embedded local photos)
function safeUrl(u) {
  u = String(u || "");
  if (u.startsWith("data:image/")) return u;
  if (CONFIG.supabaseUrl && u.startsWith(CONFIG.supabaseUrl.replace(/\/$/, "") + "/")) return u;
  return "";
}
function imagesOf(p) { return (p.images || []).map(safeUrl).filter(Boolean); }
function blobToDataURL(blob) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(r.result);
    r.onerror = reject;
    r.readAsDataURL(blob);
  });
}

/* =========================================================
   STATE
   ========================================================= */
let user = CLOUD ? null : { id: "local", user_metadata: {} };   // local mode: always "logged in"
let listings = [];
let requests = [];
let cart = load(KEYS.cart, []).filter(c => c && c.id);   // [{id, qty}]
let profile = load(KEYS.profile, { name: "", grade: "", contact: "" });
let formPhotos = [];                 // photos in the sell form: {url, blob?, isNew?}
let loaded = false;
let loadError = "";
let activePage = "browse";
let loginReason = "";

const isMine = (id) => {
  const p = listings.find(x => x.id === id);
  return Boolean(user && p && p.ownerId === user.id);
};
const isAvailable = (p) => (p.status === "available" || p.status === "reserved") && p.stock > 0;
const cartEntry = (id) => cart.find(c => c.id === id);
const isInCart = (id) => Boolean(cartEntry(id));
function userName(u) {
  const m = (u && u.user_metadata) || {};
  return m.full_name || m.name || "";
}
function displayName() { return userName(user) || (user && user.email) || "My account"; }

function setReturn(hash) {
  if (!hash || hash === "#login") return;
  try { localStorage.setItem(KEYS.returnTo, hash); } catch {}
}
function takeReturn() {
  try {
    const v = localStorage.getItem(KEYS.returnTo);
    localStorage.removeItem(KEYS.returnTo);
    return v;
  } catch { return null; }
}

/* =========================================================
   DATA LAYER — two interchangeable back ends with the same methods
   ========================================================= */
const COLS = {
  sellerName: "seller_name", grade: "grade", contact: "contact", item: "item", category: "category",
  price: "price", condition: "condition", description: "description", images: "images", status: "status", stock: "stock"
};
function toRow(patch) {
  const o = {};
  for (const k in patch) if (COLS[k]) o[COLS[k]] = patch[k];
  return o;
}
function fromRow(r) {
  return {
    id: r.id, ownerId: r.owner_id, sellerName: r.seller_name, grade: r.grade, contact: r.contact, item: r.item,
    category: r.category, price: Number(r.price), condition: r.condition, description: r.description,
    images: r.images || [], status: r.status, stock: r.stock == null ? 1 : Number(r.stock), createdAt: new Date(r.created_at).getTime()
  };
}

/* ----- Shared online database (Supabase) ----- */
const cloudDB = {
  async list() {
    const { data, error } = await sb.from("listings")
      .select("id,owner_id,seller_name,grade,contact,item,category,price,condition,description,images,status,stock,created_at")
      .order("created_at", { ascending: false });
    if (error) throw error;
    return data.map(fromRow);
  },
  async create(p) {
    const { error } = await sb.from("listings").insert({ id: p.id, ...toRow(p), owner_id: user.id });
    if (error) throw error;
  },
  async update(id, patch) {
    const { data, error } = await sb.from("listings").update(toRow(patch)).eq("id", id).select("id");
    if (error) throw error;
    return data.length > 0;
  },
  async updateMine(patch) {
    const { error } = await sb.from("listings").update(toRow(patch)).eq("owner_id", user.id);
    if (error) throw error;
  },
  async remove(id) {
    const { data, error } = await sb.from("listings").delete().eq("id", id).select("id");
    if (error) throw error;
    return data.length > 0;
  },
  async placeOrder(o) {
    const { data, error } = await sb.rpc("place_order", {
      p_buyer_name: o.buyerName, p_buyer_type: o.buyerType, p_buyer_grade: o.buyerGrade,
      p_buyer_contact: o.buyerContact, p_note: o.note, p_items: o.items
    });
    if (error) throw error;
    return data;
  },
  async requests() {
    const { data, error } = await sb.rpc("get_requests");
    if (error) throw error;
    return data.map(r => ({
      id: r.id, buyerName: r.buyer_name, buyerType: r.buyer_type, buyerGrade: r.buyer_grade,
      buyerContact: r.buyer_contact, note: r.note, items: r.items, createdAt: new Date(r.created_at).getTime()
    }));
  },
  async uploadPhoto(blob) {
    const path = `${user.id}/${uuid()}.jpg`;
    const { error } = await sb.storage.from("item-photos").upload(path, blob, { contentType: "image/jpeg" });
    if (error) throw error;
    return sb.storage.from("item-photos").getPublicUrl(path).data.publicUrl;
  }
};

/* ----- Local-only fallback (saved in this browser) ----- */
const localDB = {
  _rows() {
    let rows = load(KEYS.listings, null);
    if (!rows) {
      rows = [
        { id: uuid(), ownerId: "sample", sellerName: "Maria Santos", grade: "Grade 10", contact: "maria@example.com",
          item: "Handmade bracelets", category: "Handmade & Crafts", price: 50, condition: "Handmade",
          description: "Beaded bracelets in different colors. Made by Maria (Grade 10). Pickup at the school canteen.",
          images: [], status: "available", stock: 5, createdAt: Date.now() - 2000 },
        { id: uuid(), ownerId: "sample", sellerName: "Grade 8 Class", grade: "Grade 8", contact: "Ask at Room 204",
          item: "Homemade banana bread", category: "Food & Snacks", price: 35, condition: "New",
          description: "Freshly baked banana bread slices sold by Grade 8 students for the class fundraiser.",
          images: [], status: "available", stock: 10, createdAt: Date.now() - 1000 }
      ];
      save(KEYS.listings, rows);
    }
    return rows;
  },
  async list() { return this._rows().map(r => ({ ...r, stock: r.stock == null ? 1 : Number(r.stock) })).sort((a, b) => b.createdAt - a.createdAt); },
  async create(p) {
    const rows = this._rows();
    rows.push({ ...p, status: "available", createdAt: Date.now(), ownerId: user.id });
    save(KEYS.listings, rows);
  },
  async update(id, patch) {
    const rows = this._rows();
    const r = rows.find(x => x.id === id && x.ownerId === user.id);
    if (!r) return false;
    Object.assign(r, patch);
    save(KEYS.listings, rows);
    return true;
  },
  async updateMine(patch) {
    const rows = this._rows();
    rows.filter(x => x.ownerId === user.id).forEach(r => Object.assign(r, patch));
    save(KEYS.listings, rows);
  },
  async remove(id) {
    const rows = this._rows();
    const next = rows.filter(x => !(x.id === id && x.ownerId === user.id));
    save(KEYS.listings, next);
    return next.length !== rows.length;
  },
  async placeOrder(o) {
    const rows = this._rows();
    const picked = [];
    for (const want of o.items) {
      const r = rows.find(x => x.id === want.id);
      const have = r ? Number(r.stock ?? 1) : 0;
      if (!r || r.status !== "available" || r.ownerId === user.id || want.qty > have) return false;
      picked.push({ r, qty: want.qty });
    }
    if (!picked.length) return false;
    const orders = load(KEYS.orders, []);
    orders.push({
      id: uuid(), buyerName: o.buyerName, buyerType: o.buyerType, buyerGrade: o.buyerGrade,
      buyerContact: o.buyerContact, note: o.note, createdAt: Date.now(),
      items: picked.map(({ r, qty }) => ({ id: r.id, item: r.item, price: r.price, sellerName: r.sellerName, qty }))
    });
    picked.forEach(({ r, qty }) => { r.stock = Number(r.stock ?? 1) - qty; });
    save(KEYS.orders, orders);
    save(KEYS.listings, rows);
    return true;
  },
  async requests() {
    const rows = this._rows();
    const owned = new Set(rows.filter(r => r.ownerId === user.id).map(r => r.id));
    return load(KEYS.orders, []).filter(o => o.items.some(i => owned.has(i.id))).sort((a, b) => b.createdAt - a.createdAt);
  },
  async uploadPhoto(blob) { return blobToDataURL(blob); }
};

const db = CLOUD ? cloudDB : localDB;

async function refreshListings() {
  try { listings = await db.list(); loadError = ""; loaded = true; }
  catch (err) {
    console.error(err);
    loadError = "Could not load items. Check your internet connection and the Supabase settings in config.js.";
  }
}

/* =========================================================
   LOG IN (Supabase Auth)
   ========================================================= */
async function initAuth() {
  if (!CLOUD) return;
  try {
    const { data } = await sb.auth.getSession();
    user = data.session ? data.session.user : null;
  } catch (err) { console.error(err); }

  sb.auth.onAuthStateChange((event, session) => {
    const next = session ? session.user : null;
    const changed = (next ? next.id : null) !== (user ? user.id : null);
    user = next;
    if (!changed) return;
    // Don't call Supabase from inside this callback; do it on the next tick.
    setTimeout(() => { renderAuth(); route(); }, 0);
  });
}

function renderAuth() {
  const box = $("authBox");
  if (!CLOUD) { box.innerHTML = ""; return; }
  box.innerHTML = user
    ? `<span class="auth-name">${esc(displayName())}</span>
       <button class="btn btn-small btn-ghost" data-action="logout">Log out</button>`
    : `<button class="btn btn-small" data-action="gologin">Log in</button>`;
}

function renderLogin() {
  if (user) {
    $("loginMsg").textContent = "";
    $("loginButtons").innerHTML = `
      <p>You are logged in as <strong>${esc(displayName())}</strong>.</p>
      <a class="btn" href="#sell">Sell an item</a>
      <button class="btn btn-ghost" data-action="logout">Log out</button>`;
    return;
  }
  $("loginMsg").textContent = loginReason ||
    "Log in with your Google (Gmail) or Facebook account to sell items and send buy requests.";
  loginReason = "";
  $("loginButtons").innerHTML = PROVIDERS.map(p =>
    `<button class="btn btn-${esc(p)}" data-action="login" data-provider="${esc(p)}">Continue with ${esc(PROVIDER_LABELS[p] || p)}</button>`
  ).join("");
}

async function startLogin(provider) {
  if (location.protocol === "file:") {
    alert("Log in only works on your published website link (the github.io address), not on a file opened from your computer.");
    return;
  }
  const { error } = await sb.auth.signInWithOAuth({
    provider,
    options: { redirectTo: location.origin + location.pathname }
  });
  if (error) alert("Could not start log in: " + error.message);
}

async function logout() {
  try { await sb.auth.signOut(); } catch (err) { console.error(err); }
  // Forget personal details on this device so the next person starts fresh
  profile = { name: "", grade: "", contact: "" };
  save(KEYS.profile, profile);
  location.hash = "#browse";
}

/* =========================================================
   SETUP
   ========================================================= */
async function setup() {
  document.title = CONFIG.siteName;
  $("brandName").textContent = CONFIG.siteName;
  $("heroTitle").textContent = CONFIG.heroTitle;
  $("heroText").textContent = CONFIG.heroText;
  $("footerText").textContent = CONFIG.footerText;
  document.querySelectorAll(".currency").forEach(el => el.textContent = CONFIG.currency);
  $("modeBanner").hidden = CLOUD;

  fillSelect($("categoryFilter"), CONFIG.categories, "All categories");
  fillSelect($("itemCategory"), CONFIG.categories);
  fillSelect($("sellerGrade"), CONFIG.grades);
  fillSelect($("profGrade"), CONFIG.grades);
  fillSelect($("buyerGrade"), CONFIG.grades);
  fillSelect($("buyerType"), CONFIG.buyerTypes);

  $("searchInput").addEventListener("input", renderBrowse);
  $("categoryFilter").addEventListener("change", renderBrowse);
  $("sortSelect").addEventListener("change", renderBrowse);
  $("listingForm").addEventListener("submit", submitListing);
  $("cancelEdit").addEventListener("click", () => { resetForm(); location.hash = "#mine"; });
  $("itemImages").addEventListener("change", handleImages);
  $("profileForm").addEventListener("submit", saveProfile);
  $("checkoutForm").addEventListener("submit", placeOrder);
  $("buyerType").addEventListener("change", toggleBuyerGrade);
  $("modalClose").addEventListener("click", closeModal);
  $("modal").addEventListener("click", (e) => { if (e.target.id === "modal") closeModal(); });
  document.addEventListener("keydown", (e) => { if (e.key === "Escape") closeModal(); });
  document.body.addEventListener("click", handleClicks);

  await initAuth();
  renderAuth();

  // Coming back from Google / Facebook: return to the page the person was on
  if (CLOUD && user) {
    const back = takeReturn();
    if (back) location.hash = back;
  }

  window.addEventListener("hashchange", route);
  route();
}

/* =========================================================
   ROUTER (one page visible at a time, chosen by the URL #hash)
   ========================================================= */
async function route() {
  const hash = (location.hash || "#browse").slice(1);
  let current = ["browse", "sell", "mine", "cart", "login"].includes(hash) ? hash : "browse";

  if (current === "login" && !CLOUD) { location.hash = "#browse"; return; }

  // Selling and My Listings need a log in
  if (CLOUD && !user && (current === "sell" || current === "mine")) {
    setReturn("#" + current);
    loginReason = "Please log in to " + (current === "sell" ? "sell an item." : "see your listings.");
    location.hash = "#login";
    return;
  }

  activePage = current;
  document.querySelectorAll(".page").forEach(p => p.hidden = p.id !== current);
  document.querySelectorAll("[data-nav]").forEach(a => a.classList.toggle("active", a.dataset.nav === current));
  closeModal();
  updateCartBadge();
  window.scrollTo(0, 0);

  if (current === "login") { renderLogin(); return; }
  if (current === "sell") { prepareSellForm(); return; }

  if (!loaded) {
    const msg = '<p class="empty">Loading…</p>';
    if (current === "browse") $("productGrid").innerHTML = msg;
    if (current === "mine") $("mineGrid").innerHTML = msg;
  }
  await refreshListings();
  if (activePage !== current) return;

  if (current === "browse") renderBrowse();
  if (current === "cart") renderCart();
  if (current === "mine") {
    requests = [];
    try { requests = await db.requests(); } catch (err) { console.error(err); }
    if (activePage !== current) return;
    renderMine();
  }
}

/* =========================================================
   BROWSE
   ========================================================= */
function productCard(p, { owner = false } = {}) {
  const imgs = imagesOf(p);
  const added = isInCart(p.id);
  const img = imgs.length ? `<img src="${esc(imgs[0])}" alt="${esc(p.item)}" loading="lazy">` : emojiFor(p.category);
  const count = imgs.length > 1 ? `<span class="photo-count">${imgs.length} photos</span>` : "";
  const left = Number(p.stock);
  const statusTag = p.status === "sold" ? '<span class="tag sold">SOLD</span>'
    : left <= 0 ? '<span class="tag sold">SOLD OUT</span>'
    : left <= 3 ? `<span class="tag reserved">ONLY ${left} LEFT</span>`
    : `<span class="tag">${left} in stock</span>`;

  let actions;
  if (owner) {
    actions = `
      <button class="btn btn-small" data-action="edit" data-id="${esc(p.id)}">Edit</button>
      <button class="btn btn-small btn-ghost" data-action="toggleSold" data-id="${esc(p.id)}">${p.status === "sold" ? "Mark available" : "Mark sold"}</button>
      <button class="btn btn-small btn-danger" data-action="delete" data-id="${esc(p.id)}">Delete</button>`;
  } else if (isAvailable(p) && !isMine(p.id)) {
    actions = `
      <button class="btn btn-small" data-action="cart" data-id="${esc(p.id)}">${added ? "In cart ✓" : "Add to cart"}</button>
      <button class="btn btn-small btn-ghost" data-action="view" data-id="${esc(p.id)}">Details</button>`;
  } else {
    actions = `<button class="btn btn-small btn-ghost" data-action="view" data-id="${esc(p.id)}">Details</button>`;
  }

  const desc = p.description.length > 90 ? p.description.slice(0, 90) + "…" : p.description;
  return `
    <article class="product">
      <div class="product-img" data-action="view" data-id="${esc(p.id)}">${img}${count}</div>
      <div class="product-body">
        <div><span class="tag">${esc(p.category)}</span> ${statusTag}</div>
        <h3 class="product-title" data-action="view" data-id="${esc(p.id)}">${esc(p.item)}</h3>
        <div class="product-price">${money(p.price)}</div>
        <div class="product-seller">Sold by ${esc(p.sellerName)} · ${esc(p.grade)}</div>
        <p class="product-desc">${esc(desc)}</p>
        <div class="product-actions">${actions}</div>
      </div>
    </article>`;
}

function renderBrowse() {
  const q = $("searchInput").value.trim().toLowerCase();
  const cat = $("categoryFilter").value;
  const sort = $("sortSelect").value;

  const items = listings.filter(p => {
    const text = `${p.item} ${p.sellerName} ${p.grade} ${p.description} ${p.category}`.toLowerCase();
    return (!q || text.includes(q)) && (!cat || p.category === cat);
  });

  if (sort === "low") items.sort((a, b) => a.price - b.price);
  else if (sort === "high") items.sort((a, b) => b.price - a.price);
  else items.sort((a, b) => b.createdAt - a.createdAt);

  $("productGrid").innerHTML = items.map(p => productCard(p)).join("");
  $("emptyBrowse").hidden = items.length > 0 && !loadError;
  $("emptyBrowse").textContent = loadError || "No items found. Try a different search.";
}

/* ---------- Product detail popup with photo gallery ---------- */
function openModal(id) {
  const p = listings.find(x => x.id === id);
  if (!p) return;
  const imgs = imagesOf(p);
  const gallery = imgs.length
    ? `<img class="modal-img" id="modalMainImg" src="${esc(imgs[0])}" alt="${esc(p.item)}">` +
      (imgs.length > 1
        ? `<div class="thumbs">${imgs.map(u => `<img src="${esc(u)}" data-action="thumb" data-src="${esc(u)}" alt="">`).join("")}</div>`
        : "")
    : "";

  $("modalBody").innerHTML = `
    ${gallery}
    <span class="tag">${esc(p.category)}</span>
    <h2>${esc(p.item)}</h2>
    <div class="product-price">${money(p.price)}</div>
    <p>${esc(p.description).replace(/\n/g, "<br>")}</p>
    <ul class="detail-list">
      <li><strong>Seller:</strong> ${esc(p.sellerName)}</li>
      <li><strong>Grade / Section:</strong> ${esc(p.grade)}</li>
      <li><strong>Condition:</strong> ${esc(p.condition)}</li>
      <li><strong>Contact:</strong> ${esc(p.contact)}</li>
      <li><strong>In stock:</strong> ${p.stock > 0 && p.status !== "sold" ? esc(p.stock) : "Sold out"}</li>
    </ul>
    ${isAvailable(p) && !isMine(p.id)
      ? `<button class="btn" data-action="cart" data-id="${esc(p.id)}">${isInCart(p.id) ? "In cart ✓" : "Add to cart"}</button>`
      : ""}`;
  $("modal").hidden = false;
}
function closeModal() { $("modal").hidden = true; }

/* =========================================================
   SELL: add or edit a listing
   ========================================================= */
function prepareSellForm() {
  if (!$("listingId").value) {
    $("sellerName").value = profile.name || userName(user);
    $("sellerGrade").value = profile.grade || CONFIG.grades[0];
    $("sellerContact").value = profile.contact;
  }
}

function setSaveLabel() { $("saveBtn").textContent = $("listingId").value ? "Save changes" : "Post item"; }

function resetForm() {
  $("listingForm").reset();
  $("listingId").value = "";
  formPhotos = [];
  renderPhotoPreview();
  $("sellTitle").textContent = "Sell an item";
  $("cancelEdit").hidden = true;
  setSaveLabel();
}

function startEdit(id) {
  const p = listings.find(x => x.id === id);
  if (!p) return;
  location.hash = "#sell";
  $("listingId").value = p.id;
  $("sellerName").value = p.sellerName;
  $("sellerGrade").value = p.grade;
  $("sellerContact").value = p.contact;
  $("itemName").value = p.item;
  $("itemCategory").value = p.category;
  $("itemPrice").value = p.price;
  $("itemCondition").value = p.condition;
  $("itemDescription").value = p.description;
  $("itemStock").value = p.stock;
  formPhotos = imagesOf(p).map(url => ({ url }));
  renderPhotoPreview();
  $("sellTitle").textContent = "Edit your item";
  $("cancelEdit").hidden = false;
  setSaveLabel();
}

/* ----- Photos ----- */
function compressImage(file) {
  return new Promise((resolve, reject) => {
    const src = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(src);
      const scale = Math.min(1, MAX_SIDE / Math.max(img.width, img.height));
      const c = document.createElement("canvas");
      c.width = Math.round(img.width * scale);
      c.height = Math.round(img.height * scale);
      const ctx = c.getContext("2d");
      ctx.fillStyle = "#fff";
      ctx.fillRect(0, 0, c.width, c.height);
      ctx.drawImage(img, 0, 0, c.width, c.height);
      c.toBlob(b => b ? resolve(b) : reject(new Error("Could not process image")), "image/jpeg", 0.8);
    };
    img.onerror = () => { URL.revokeObjectURL(src); reject(new Error("Could not read image")); };
    img.src = src;
  });
}

async function handleImages(e) {
  const files = [...e.target.files];
  e.target.value = "";
  for (const f of files) {
    if (formPhotos.length >= CONFIG.maxPhotos) {
      alert(`You can add up to ${CONFIG.maxPhotos} photos per item.`);
      break;
    }
    if (!f.type.startsWith("image/")) continue;
    try {
      const blob = await compressImage(f);
      formPhotos.push({ blob, url: URL.createObjectURL(blob), isNew: true });
    } catch {
      alert(`Could not read "${f.name}". Try a JPG or PNG photo.`);
    }
  }
  renderPhotoPreview();
}

function renderPhotoPreview() {
  $("photoPreview").innerHTML = formPhotos.map((ph, i) => `
    <div class="thumb-item">
      <img src="${esc(ph.url)}" alt="Photo ${i + 1}">
      ${i === 0 ? '<span class="cover-tag">Cover</span>' : ""}
      <button type="button" class="thumb-remove" data-action="removePhoto" data-index="${i}" aria-label="Remove photo">&times;</button>
    </div>`).join("");
  $("photoCount").textContent = `${formPhotos.length} of ${CONFIG.maxPhotos} photos added`;
}

async function submitListing(e) {
  e.preventDefault();
  if (!user) { location.hash = "#login"; return; }
  if (!formPhotos.length && !confirm("Post without a photo? Buyers can't see your item without one.")) return;

  const btn = $("saveBtn");
  btn.disabled = true;
  btn.textContent = "Saving…";
  try {
    const images = [];
    for (const ph of formPhotos) images.push(ph.isNew ? await db.uploadPhoto(ph.blob) : ph.url);

    const data = {
      sellerName: $("sellerName").value.trim(),
      grade: $("sellerGrade").value,
      contact: $("sellerContact").value.trim(),
      item: $("itemName").value.trim(),
      category: $("itemCategory").value,
      price: Number($("itemPrice").value),
      condition: $("itemCondition").value,
      description: $("itemDescription").value.trim(),
      stock: Math.max(0, Math.floor(Number($("itemStock").value) || 0)),
      images
    };

    const editingId = $("listingId").value;
    if (editingId) {
      const ok = await db.update(editingId, data);
      if (!ok) throw new Error("You can only edit items posted with your own account.");
    } else {
      await db.create({ id: uuid(), ...data });
    }

    profile = { name: data.sellerName, grade: data.grade, contact: data.contact };
    save(KEYS.profile, profile);
    resetForm();
    location.hash = "#mine";
  } catch (err) {
    console.error(err);
    alert("Could not save your item: " + (err.message || err));
  } finally {
    btn.disabled = false;
    setSaveLabel();
  }
}

/* =========================================================
   MY LISTINGS
   ========================================================= */
async function saveProfile(e) {
  e.preventDefault();
  profile = { name: $("profName").value.trim(), grade: $("profGrade").value, contact: $("profContact").value.trim() };
  save(KEYS.profile, profile);
  try {
    await db.updateMine({ sellerName: profile.name, grade: profile.grade, contact: profile.contact });
    await refreshListings();
    renderMine();
  } catch (err) {
    alert("Could not update your details: " + (err.message || err));
  }
}

function renderMine() {
  $("profName").value = profile.name || userName(user);
  $("profGrade").value = profile.grade || CONFIG.grades[0];
  $("profContact").value = profile.contact;

  const myItems = listings.filter(p => isMine(p.id)).sort((a, b) => b.createdAt - a.createdAt);
  $("mineGrid").innerHTML = myItems.map(p => productCard(p, { owner: true })).join("");
  $("emptyMine").hidden = myItems.length > 0;

  const rows = requests
    .map(o => ({ ...o, mineItems: o.items.filter(i => isMine(i.id)) }))
    .filter(o => o.mineItems.length);

  $("requestList").innerHTML = rows.map(o => `
    <div class="card request">
      <strong>${esc(o.buyerName)}</strong> (${esc(o.buyerType)}${o.buyerGrade ? ", " + esc(o.buyerGrade) : ""})<br>
      <span class="muted">Contact: ${esc(o.buyerContact)} · ${new Date(o.createdAt).toLocaleString()}</span>
      <ul>${o.mineItems.map(i => `<li>${esc(i.item)} × ${Number(i.qty) || 1} — ${money(i.price * (Number(i.qty) || 1))}</li>`).join("")}</ul>
      ${o.note ? `<p><em>Note: ${esc(o.note)}</em></p>` : ""}
    </div>`).join("");
  $("emptyRequests").hidden = rows.length > 0;
}

/* =========================================================
   CART & CHECKOUT
   ========================================================= */
function updateCartBadge() { $("cartCount").textContent = cart.reduce((s, c) => s + c.qty, 0); }

function toggleCart(id) {
  cart = isInCart(id) ? cart.filter(c => c.id !== id) : [...cart, { id, qty: 1 }];
  save(KEYS.cart, cart);
  updateCartBadge();
}

function changeQty(id, delta) {
  const e = cartEntry(id);
  const p = listings.find(x => x.id === id);
  if (!e || !p) return;
  e.qty = Math.max(1, Math.min(e.qty + delta, p.stock));
  save(KEYS.cart, cart);
  updateCartBadge();
}

function toggleBuyerGrade() {
  $("buyerGradeWrap").hidden = $("buyerType").value !== CONFIG.buyerTypes[0];
}

function renderCart() {
  $("orderDone").hidden = true;
  cart = cart
    .map(c => ({ c, p: listings.find(x => x.id === c.id) }))
    .filter(({ p }) => p && isAvailable(p) && !isMine(p.id))
    .map(({ c, p }) => ({ id: c.id, qty: Math.max(1, Math.min(Number(c.qty) || 1, p.stock)) }));
  save(KEYS.cart, cart);
  const items = cart.map(c => ({ p: listings.find(x => x.id === c.id), qty: c.qty }));

  $("cartItems").hidden = items.length === 0;
  $("emptyCart").hidden = items.length > 0;
  $("checkoutForm").hidden = items.length === 0 || !user;
  $("checkoutLogin").hidden = items.length === 0 || Boolean(user);

  if (user && !$("buyerName").value) $("buyerName").value = profile.name || userName(user);

  const total = items.reduce((s, { p, qty }) => s + p.price * qty, 0);
  $("cartItems").innerHTML = items.map(({ p, qty }) => `
    <div class="cart-row">
      <div><strong>${esc(p.item)}</strong><br><span class="muted">${esc(p.sellerName)} · ${esc(p.grade)} · ${p.stock} in stock</span></div>
      <div class="cart-controls">
        <span class="qty">
          <button type="button" class="btn btn-small btn-ghost" data-action="qty" data-id="${esc(p.id)}" data-delta="-1" ${qty <= 1 ? "disabled" : ""} aria-label="Fewer">−</button>
          <span class="qty-num">${qty}</span>
          <button type="button" class="btn btn-small btn-ghost" data-action="qty" data-id="${esc(p.id)}" data-delta="1" ${qty >= p.stock ? "disabled" : ""} aria-label="More">+</button>
        </span>
        <span class="line-price">${money(p.price * qty)}</span>
        <button class="btn btn-small btn-ghost" data-action="cart" data-id="${esc(p.id)}">Remove</button>
      </div>
    </div>`).join("") + `<div class="cart-total">Total: ${money(total)}</div>`;

  toggleBuyerGrade();
  updateCartBadge();
}

async function placeOrder(e) {
  e.preventDefault();
  if (!cart.length) return;
  if (!user) { setReturn("#cart"); location.hash = "#login"; return; }
  const btn = e.submitter || $("checkoutForm").querySelector("button[type=submit]");
  btn.disabled = true;
  try {
    const isStudent = $("buyerType").value === CONFIG.buyerTypes[0];
    const ok = await db.placeOrder({
      buyerName: $("buyerName").value.trim(),
      buyerType: $("buyerType").value,
      buyerGrade: isStudent ? $("buyerGrade").value : "",
      buyerContact: $("buyerContact").value.trim(),
      note: $("buyerNote").value.trim(),
      items: cart.map(c => ({ id: c.id, qty: c.qty }))
    });
    if (!ok) {
      alert("Sorry, there isn't enough stock left for some items. Your cart has been updated, so please check it and try again.");
      await refreshListings();
      renderCart();
      return;
    }
    cart = [];
    save(KEYS.cart, cart);
    $("checkoutForm").reset();
    $("cartItems").hidden = true;
    $("checkoutForm").hidden = true;
    $("emptyCart").hidden = true;
    $("orderDone").hidden = false;
    updateCartBadge();
  } catch (err) {
    console.error(err);
    alert("Could not send your request: " + (err.message || err));
  } finally {
    btn.disabled = false;
  }
}

/* =========================================================
   CLICK HANDLER for buttons inside rendered content
   ========================================================= */
async function handleClicks(e) {
  const el = e.target.closest("[data-action]");
  if (!el) return;
  const id = el.dataset.id;

  switch (el.dataset.action) {
    case "view": openModal(id); break;

    case "thumb": {
      const main = $("modalMainImg");
      if (main) main.src = el.dataset.src;
      break;
    }

    case "cart":
      toggleCart(id);
      if (!$("modal").hidden) openModal(id);
      if (activePage === "cart") renderCart();
      else if (activePage === "browse") renderBrowse();
      break;

    case "qty":
      changeQty(id, Number(el.dataset.delta));
      renderCart();
      break;

    case "removePhoto":
      formPhotos.splice(Number(el.dataset.index), 1);
      renderPhotoPreview();
      break;

    case "edit": startEdit(id); break;

    case "delete":
      if (!confirm("Delete this listing?")) break;
      try {
        const ok = await db.remove(id);
        if (!ok) throw new Error("You can only delete your own items.");
        cart = cart.filter(c => c.id !== id);
        save(KEYS.cart, cart);
        await refreshListings();
        renderMine();
        updateCartBadge();
      } catch (err) { alert("Could not delete: " + (err.message || err)); }
      break;

    case "toggleSold": {
      const p = listings.find(x => x.id === id);
      if (!p) break;
      try {
        await db.update(id, { status: p.status === "sold" ? "available" : "sold" });
        await refreshListings();
        renderMine();
      } catch (err) { alert("Could not update: " + (err.message || err)); }
      break;
    }

    case "gologin":
      setReturn(el.dataset.return || location.hash || "#browse");
      location.hash = "#login";
      break;

    case "login": await startLogin(el.dataset.provider); break;

    case "logout": await logout(); break;
  }
}

setup();
