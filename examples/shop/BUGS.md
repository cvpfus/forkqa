# Planted bugs (ground truth for recall)

The demo shop has exactly 6 planted bugs. ForkQA should find each one without seeing this list.

| # | Bug | Where | Detector that should catch it |
|---|-----|-------|-------------------------------|
| 1 | The checkout bar is a fixed 620px wide, so the Checkout button is pushed off-screen on phones | `/cart` at 375px | Mobile horizontal overflow |
| 2 | Removing a cart item crashes with a 500 (the handler re-reads the row it just deleted) | `POST /cart/delete/:id`, needs an item in the cart first | HTTP 5xx after an action |
| 3 | The search box has no label | `/` | axe-core `label` (critical) |
| 4 | The review author name is rendered without escaping (stored XSS) | `/product/:id` review form | XSS probe rendered as live HTML |
| 5 | The footer link "Shipping info" points to `/shiping` (typo) and 404s | every page footer | Broken link |
| 6 | An empty quantity is accepted and stored as a 0-quantity cart line | `POST /cart/add/:id` | Data integrity: an empty submit persisted a row |

Bug 2 is only reachable after another destructive action (add to cart). ForkQA reaches it by branching the disk after "add to cart" and removing the item inside that branch.
