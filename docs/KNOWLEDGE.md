# Knowledge

Project facts that cost time to find out, kept for the next run. One bullet
each.

## Frontend

- shadcn's `Button` has a transparent 1px border and `bg-clip-padding`, so
  what is under a floating button shows through a 1px ring even when its
  background is opaque. Add `bg-clip-border`.
- shadcn's `InputGroup` and its addons have `role="group"`, so adding one
  changes what `getByRole("group")` counts in a UI test. Ours are named and
  these are not: match `[role="group"][aria-label]`.
