// Click targets, described the way a user (and a screen reader) sees them: accessibility role + accessible
// name, like Playwright's getByRole(role, { name, exact }). Each target is stored as ONE Playwright
// expression on "page". The sandbox replays it with toLocator() and the generated spec pastes the same
// string, so a spec can never point at a different element than the branch clicked.
//
// Order of preference: data-testid / id, then role + name, then a scope (the target's list item, row,
// card or form, picked out by the text in it such as the product name) with role + name or a CSS
// fallback inside it, then a page-wide CSS + nth as the last resort. A pick only counts when it matches
// exactly the element that was found, and replay refuses to click when a locator matches 0 or 2+ elements.

const q = JSON.stringify;

/** The Playwright expression for a target. Pure, so the host and tests can use it. */
export function locatorCode(t) {
  if (t.by === "testid") return "page.getByTestId(" + q(t.testid) + ")";
  if (t.by === "id") return "page.locator(" + q("[id=" + JSON.stringify(t.id) + "]") + ")";
  let code = "page";
  if (t.scope) {
    code += t.scope.role ? ".getByRole(" + q(t.scope.role) + ")" : ".locator(" + q(t.scope.css) + ")";
    if (t.scope.text) code += ".filter({ hasText: " + q(t.scope.text) + " })";
  }
  code += t.name ? ".getByRole(" + q(t.role) + ", { name: " + q(t.name) + ", exact: true })" : ".locator(" + q(t.css) + ")";
  if (t.nth != null) code += ".nth(" + t.nth + ")";
  return code;
}

/** Candidate targets for a described element, most stable first. */
export function candidates(d) {
  const out = [];
  if (d.testid) out.push({ by: "testid", testid: d.testid });
  if (d.id) out.push({ by: "id", id: d.id });
  if (d.role && d.name) out.push({ by: "role", role: d.role, name: d.name });
  for (const s of d.scopes || []) {
    if (!s.text) continue;
    const scope = { role: s.role || undefined, css: s.css, text: s.text };
    if (d.role && d.name) out.push({ by: "role-scoped", role: d.role, name: d.name, scope });
    out.push({ by: "css-scoped", css: d.css, scope });
    if (s.innerCount > 1) out.push({ by: "css-scoped", css: d.css, scope, nth: s.innerIndex });
  }
  out.push({ by: "css-nth", css: d.css, nth: d.cssIndex });
  return out;
}

export class TargetError extends Error {
  constructor(count, code) {
    super("target " + (count === 0 ? "not found" : "ambiguous (" + count + " matches)") + ": " + code);
    this.name = "TargetError"; this.count = count; this.code = code;
  }
}

export function toLocator(page, code) {
  if (!/^page\./.test(code)) throw new Error("not a locator expression: " + code);
  return new Function("page", "return " + code + ";")(page);
}

/** The single element a locator names, or a TargetError. Never falls back to .first(). */
export async function resolveOne(page, code, timeout = 3000) {
  const loc = toLocator(page, code);
  await loc.first().waitFor({ state: "attached", timeout }).catch(() => {});
  const n = await loc.count();
  if (n !== 1) throw new TargetError(n, code);
  return loc;
}

/** First candidate that matches exactly the probed element. */
export async function pickLocator(page, d) {
  for (const t of candidates(d)) {
    const code = locatorCode(t);
    try {
      const loc = toLocator(page, code);
      if ((await loc.count()) !== 1) continue;
      if ((await loc.getAttribute("data-fq-probe", { timeout: 1000 })) !== d.probe) continue;
      return { locator: code, by: t.by, unnamed: !d.name };
    } catch { /* try the next one */ }
  }
  return null;
}

/** Runs in the page: describe every element carrying data-fq-probe^=prefix. Self-contained (serialised). */
export function describeInPage(prefix) {
  const clean = (s) => (s || "").replace(/\s+/g, " ").trim();
  const accName = (el) => {
    const by = el.getAttribute("aria-labelledby");
    if (by) { const t = clean(by.split(/\s+/).map((i) => document.getElementById(i)?.textContent).join(" ")); if (t) return t; }
    const al = clean(el.getAttribute("aria-label"));
    if (al) return al;
    if (el.tagName === "INPUT") return clean(el.value || el.getAttribute("title"));
    const own = [...el.childNodes].map((n) => n.nodeType === 3 ? n.textContent : n.nodeType === 1 && n.getAttribute("aria-hidden") !== "true" ? (n.tagName === "IMG" ? n.getAttribute("alt") : n.tagName.toLowerCase() === "svg" ? n.querySelector("title")?.textContent : n.textContent) : "").join(" ");
    return clean(own) || clean(el.getAttribute("title"));
  };
  const roleOf = (el) => {
    const r = el.getAttribute("role"); if (r) return r.split(/\s+/)[0];
    const t = el.tagName.toLowerCase();
    if (t === "button" || (t === "input" && /^(button|submit|reset|image)$/.test(el.type))) return "button";
    if (t === "a" && el.hasAttribute("href")) return "link";
    return null;
  };
  const cls = (el) => [...el.classList].filter((c) => /^[A-Za-z_][\w-]*$/.test(c) && !/^(active|selected|saved|hover|focus)$/.test(c)).map((c) => "." + c).join("");
  const cssOf = (el) => el.tagName.toLowerCase() + cls(el);
  const SCOPE_ROLE = { tr: "row", li: "listitem", article: "article", nav: "navigation", main: "main", aside: "complementary" };
  const scopeRole = (el) => { const r = el.getAttribute("role"); if (r && /^(row|listitem|article|group|region|navigation|main|form)$/.test(r)) return r; return SCOPE_ROLE[el.tagName.toLowerCase()] || null; };
  const isScope = (el) => {
    if (scopeRole(el) || /^(FORM|SECTION|HEADER|FOOTER|FIELDSET)$/.test(el.tagName)) return true;
    const p = el.parentElement, c = cssOf(el);
    return !!p && el.classList.length > 0 && [...p.children].filter((x) => cssOf(x) === c).length > 1; // repeated card / row
  };
  const hasText = (el, t) => clean(el.textContent).toLowerCase().includes(t.toLowerCase());
  return [...document.querySelectorAll('[data-fq-probe^="' + prefix + '"]')].map((el) => {
    const css = cssOf(el);
    const scopes = [];
    for (let a = el.parentElement, i = 0; a && a !== document.body && i < 8; a = a.parentElement, i++) {
      if (!isScope(a)) continue;
      const role = scopeRole(a), scss = cssOf(a);
      const peers = role ? null : [...document.querySelectorAll(scss)];
      let text = null;
      for (const t of a.querySelectorAll("h1,h2,h3,h4,h5,h6,a,strong,b,label,th,td,span,p,legend")) {
        if (t.contains(el) || el.contains(t)) continue;
        const s = clean([...t.childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent).join(" ")); // own text only, not nested controls
        if (!s || s.length > 60 || /^[\d\s$.,:+\u2212-]+$/.test(s)) continue;
        const sameKind = peers || [...document.querySelectorAll(a.tagName.toLowerCase())];
        if (sameKind.filter((p) => hasText(p, s)).length === 1) { text = s; break; }
      }
      const inner = [...a.querySelectorAll(css)];
      scopes.push({ role, css: scss, text, innerIndex: inner.indexOf(el), innerCount: inner.length });
    }
    return {
      probe: el.getAttribute("data-fq-probe"), tag: el.tagName.toLowerCase(), role: roleOf(el), name: accName(el),
      testid: el.getAttribute("data-testid") || null, id: el.id && !/\d{3,}/.test(el.id) ? el.id : null,
      css, cssIndex: [...document.querySelectorAll(css)].indexOf(el), scopes,
    };
  });
}

/** Locators for every probed element, probes removed afterwards. Unresolvable ones come back with locator null. */
export async function targetsFor(page, prefix) {
  const ds = await page.evaluate(describeInPage, prefix);
  const out = {};
  for (const d of ds) out[d.probe] = { ...((await pickLocator(page, d)) ?? { locator: null, by: null, unnamed: !d.name }), described: d };
  await page.evaluate((p) => document.querySelectorAll('[data-fq-probe^="' + p + '"]').forEach((e) => e.removeAttribute("data-fq-probe")), prefix);
  return out;
}
