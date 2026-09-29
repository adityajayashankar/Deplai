# inventory

## Mission

Deliver an inventory management product: items with SKUs and stock levels across locations, stock movements that keep quantities correct, suppliers, and low-stock visibility.

## Repository discovery

- Read the Prisma schema for Item, Location, StockLevel or StockMovement, and Supplier models, including unique SKU constraints and movement type enums.
- Read the spec journeys to learn which receive, adjust and search actions Deplai will verify.

## Implementation playbook

Pages:
- `/` dashboard (signed-in): total SKUs, total units, low-stock items (quantity at or below the reorder point) and recent movements.
- `/items`: searchable, filterable table (SKU, name, category, on-hand quantity, reorder point, supplier) with low-stock rows highlighted; "New item" form.
- `/items/[id]`: item details, quantity per location, movement history, and forms to "Receive stock" and "Adjust stock" (quantity plus reason).
- `/suppliers`: supplier list with item counts.

Correctness:
- Record every change as a StockMovement and update the on-hand quantity in the same `prisma.$transaction`; never edit quantities without a movement.
- Reject adjustments that would make stock negative with a clear inline error.
- SKUs are unique; catch Prisma error P2002 and show "SKU already exists".
- Seed realistic items, a few locations and a movement history that sums to the seeded quantities.

## Verification

- Receiving stock increases the on-hand quantity and adds a movement row.
- A negative adjustment below zero is rejected.
- Low-stock items appear on the dashboard and are highlighted in the table.
- Search by SKU or name finds the item.

## Completion criteria

Inventory journeys complete against persisted data, quantities always equal the sum of movements, and tables stay usable on mobile.
