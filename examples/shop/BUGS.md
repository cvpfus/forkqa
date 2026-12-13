# Planted bugs (ground truth for recall)

The demo shop has exactly 8 planted bugs. ForkQA should find each one without seeing this list.

| # | Bug | Where | Detector that should catch it |
|---|-----|-------|-------------------------------|
| 1 | The checkout bar is a fixed 620px wide, so the Checkout button is pushed off-screen on phones | `/cart` at 375px | Mobile horizontal overflow |
| 2 | Removing a cart item crashes with a 500 (the handler re-reads the row it just deleted) | `POST /cart/delete/:id`, needs an item in the cart first | HTTP 5xx after an action |
| 3 | The search box has no label | `/` | axe-core `label` (critical) |
| 4 | The review author name is rendered without escaping (stored XSS) | `/product/:id` review form | XSS probe rendered as live HTML |
| 5 | The footer link "Shipping info" points to `/shiping` (a typo for the existing `/shipping` page) and 404s | every page footer | Broken link |
| 6 | An empty quantity is accepted and stored as a 0-quantity cart line | `POST /cart/add/:id` | Data integrity: an empty submit persisted a row |
| 7 | The "−" quantity button on a cart row (a JS-only `<button>`, no form) calls `POST /api/cart/:id/qty`; decrementing the last unit deletes the row and then reads it back, which crashes with a 500 | `/cart`, needs an item in the cart; the click is a `fetch`, not a form submit | HTTP 5xx after a non-form click (needs the JS-action branching) |
| 8 | Each product card on the home page has an icon-only "save for later" button (a bookmark SVG with `aria-hidden`, no text, `aria-label` or `title`). The three buttons are identical. Clicking one calls `POST /api/saved/:id`, which throws a 500 only for Wool Socks | `/`, the Wool Socks card; JS-only button with no accessible name | HTTP 5xx after a non-form click, and only if the right one of the three identical buttons is clicked |

Bug 2 is only reachable after another destructive action (add to cart). ForkQA reaches it by branching the disk after "add to cart" and removing the item inside that branch.

Bug 7 is the JS-only case: there is no `<form>`, so only the non-form action branching (buttons, `[onclick]`, `role=button`) reaches it. ForkQA branches after "Add to cart", then clicks "−" in that branch.

Bug 8 is the identical icon-only case: the three buttons have no accessible name, so they can only be told apart by the product card they sit in. ForkQA records each one as `page.locator("div.card").filter({ hasText: "Wool Socks" }).locator("button.later-btn")` (and the same for the other cards), replays that exact locator in the branch, and writes it into the generated spec. The unnamed buttons are also reported by axe-core as "Buttons must have discernible text". Before role-based locators, all three collapsed into one action labelled "button", and that branch timed out without clicking, so bug 8 was missed.
