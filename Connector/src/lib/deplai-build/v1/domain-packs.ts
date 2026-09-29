import type { AcceptanceJourney, ProductEntity } from './product-spec';

/**
 * Deterministic product patterns used when the product analyst model is unavailable or
 * returns an invalid spec. They seed a coherent product; they are not hardcoded runners.
 */
export type DomainPack = {
  id: string;
  label: string;
  detect: RegExp;
  entities: ProductEntity[];
  pages: Array<{ name: string; route: string; purpose: string; access: 'public' | 'signed-in' | 'admin' }>;
  journeys: AcceptanceJourney[];
  filters: string[];
  search: string[];
  dashboard: string[];
  seedData: string[];
  tone: string;
};

const f = (name: string, type: ProductEntity['fields'][number]['type'], extra: Partial<ProductEntity['fields'][number]> = {}) => ({ name, type, required: true, ...extra });

export const DOMAIN_PACKS: DomainPack[] = [
  {
    id: 'ecommerce',
    label: 'Online store',
    detect: /\b(shop|shopping|store|storefront|e-?commerce|catalog|cart|checkout|products?)\b/i,
    entities: [
      { name: 'Category', description: 'Group of products shown as a storefront filter.', fields: [f('name', 'string', { unique: true }), f('slug', 'string', { unique: true })], relations: [{ name: 'products', target: 'Product', kind: 'one-to-many', required: false }] },
      { name: 'Product', description: 'Item for sale with price, image and stock.', fields: [f('name', 'string'), f('slug', 'string', { unique: true }), f('description', 'text'), f('price', 'decimal'), f('imageUrl', 'url'), f('stock', 'int', { default: '0' }), f('active', 'boolean', { default: 'true' })], relations: [{ name: 'category', target: 'Category', kind: 'many-to-one', required: true, onDelete: 'Restrict' }] },
      { name: 'Cart', description: 'Shopping cart identified by an anonymous session cookie.', fields: [f('sessionId', 'string', { unique: true })], relations: [{ name: 'items', target: 'CartItem', kind: 'one-to-many', required: false }] },
      { name: 'CartItem', description: 'Product and quantity in a cart.', fields: [f('quantity', 'int', { default: '1' })], relations: [{ name: 'cart', target: 'Cart', kind: 'many-to-one', required: true, onDelete: 'Cascade' }, { name: 'product', target: 'Product', kind: 'many-to-one', required: true, onDelete: 'Cascade' }] },
      { name: 'Order', description: 'Placed order created from a cart.', fields: [f('email', 'string'), f('total', 'decimal'), f('status', 'enum', { enumValues: ['PENDING', 'PAID', 'SHIPPED'], default: 'PENDING' })], relations: [] },
    ],
    pages: [
      { name: 'Storefront', route: '/', purpose: 'Featured products and category navigation.', access: 'public' },
      { name: 'Catalog', route: '/products', purpose: 'All products with category filtering.', access: 'public' },
      { name: 'Product detail', route: '/products/[slug]', purpose: 'Product information with add to cart.', access: 'public' },
      { name: 'Cart', route: '/cart', purpose: 'Cart items, quantities and total.', access: 'public' },
      { name: 'Admin products', route: '/admin/products', purpose: 'Create, edit and remove products.', access: 'admin' },
    ],
    journeys: [
      { id: 'browse-catalog', title: 'Browse the catalog', role: 'visitor', priority: 'core', goal: 'A shopper sees real products.', steps: ['Open the storefront', 'Open the product catalog'], outcome: 'Several products with names and prices are visible.' },
      { id: 'filter-category', title: 'Filter by category', role: 'visitor', priority: 'core', goal: 'A shopper narrows products by category.', steps: ['Open the catalog', 'Choose a category filter'], outcome: 'Only products from the chosen category are listed.' },
      { id: 'add-to-cart', title: 'Add a product to the cart', role: 'visitor', priority: 'core', goal: 'A shopper adds an item and sees it in the cart.', steps: ['Open a product detail page', 'Add the product to the cart', 'Open the cart'], outcome: 'The cart lists the product with quantity 1 and a total.' },
      { id: 'admin-create-product', title: 'Admin creates a product', role: 'ADMIN', priority: 'core', goal: 'An admin manages the catalog.', steps: ['Sign in as the admin preview account', 'Open product administration', 'Create a product with name and price'], outcome: 'The new product appears in the admin list and the storefront catalog.' },
    ],
    filters: ['Filter products by category'],
    search: ['Search products by name'],
    dashboard: [],
    seedData: ['4 categories', '12 products with realistic names, prices, descriptions and image URLs', 'stock values between 0 and 50'],
    tone: 'Modern retail storefront with strong product imagery and clear calls to action.',
  },
  {
    id: 'crm',
    label: 'CRM',
    detect: /\b(crm|customer relationship|leads?|contacts?|deals?|pipeline|clients?)\b/i,
    entities: [
      { name: 'Company', description: 'Organization a contact belongs to.', fields: [f('name', 'string'), f('industry', 'string', { required: false })], relations: [{ name: 'contacts', target: 'Contact', kind: 'one-to-many', required: false }] },
      { name: 'Contact', description: 'Person tracked in the CRM.', fields: [f('name', 'string'), f('email', 'string', { unique: true }), f('phone', 'string', { required: false })], relations: [{ name: 'company', target: 'Company', kind: 'many-to-one', required: false, onDelete: 'SetNull' }] },
      { name: 'Deal', description: 'Sales opportunity moving through pipeline stages.', fields: [f('title', 'string'), f('value', 'decimal'), f('stage', 'enum', { enumValues: ['LEAD', 'QUALIFIED', 'PROPOSAL', 'WON', 'LOST'], default: 'LEAD' })], relations: [{ name: 'contact', target: 'Contact', kind: 'many-to-one', required: true, onDelete: 'Cascade' }] },
    ],
    pages: [
      { name: 'Dashboard', route: '/', purpose: 'Pipeline totals and recent activity.', access: 'signed-in' },
      { name: 'Contacts', route: '/contacts', purpose: 'Search and create contacts.', access: 'signed-in' },
      { name: 'Deals', route: '/deals', purpose: 'Pipeline by stage.', access: 'signed-in' },
    ],
    journeys: [
      { id: 'create-contact', title: 'Create a contact', role: 'USER', priority: 'core', goal: 'A salesperson records a new contact.', steps: ['Sign in', 'Open contacts', 'Create a contact'], outcome: 'The new contact is listed after reload.' },
      { id: 'move-deal', title: 'Advance a deal', role: 'USER', priority: 'core', goal: 'A salesperson moves a deal to the next stage.', steps: ['Open deals', 'Change a deal stage'], outcome: 'The deal shows the new stage.' },
    ],
    filters: ['Filter deals by stage'], search: ['Search contacts by name or email'], dashboard: ['Open pipeline value by stage'],
    seedData: ['5 companies', '15 contacts', '12 deals across stages'], tone: 'Calm, data-dense business tool.',
  },
  {
    id: 'booking',
    label: 'Booking',
    detect: /\b(booking|appointments?|reservations?|schedul\w*|slots?)\b/i,
    entities: [
      { name: 'Service', description: 'Bookable service with duration and price.', fields: [f('name', 'string'), f('durationMinutes', 'int'), f('price', 'decimal')], relations: [] },
      { name: 'Appointment', description: 'Booked time slot for a service.', fields: [f('customerName', 'string'), f('customerEmail', 'string'), f('startsAt', 'datetime'), f('status', 'enum', { enumValues: ['BOOKED', 'CANCELLED', 'COMPLETED'], default: 'BOOKED' })], relations: [{ name: 'service', target: 'Service', kind: 'many-to-one', required: true, onDelete: 'Restrict' }] },
    ],
    pages: [
      { name: 'Services', route: '/', purpose: 'Available services.', access: 'public' },
      { name: 'Book', route: '/book', purpose: 'Choose service and time.', access: 'public' },
      { name: 'Admin appointments', route: '/admin/appointments', purpose: 'Manage appointments.', access: 'admin' },
    ],
    journeys: [
      { id: 'book-appointment', title: 'Book an appointment', role: 'visitor', priority: 'core', goal: 'A customer books a slot.', steps: ['Open services', 'Choose a service and time', 'Submit the booking'], outcome: 'A confirmation shows the booked service and time.' },
    ],
    filters: ['Filter appointments by status'], search: [], dashboard: ['Upcoming appointments'],
    seedData: ['4 services', '10 appointments over the next week'], tone: 'Friendly, trustworthy scheduling experience.',
  },
  {
    id: 'project-management',
    label: 'Project management',
    detect: /\b(project management|projects?|tasks?|kanban|sprints?|issues?|to-?dos?)\b/i,
    entities: [
      { name: 'Project', description: 'Container for related tasks.', fields: [f('name', 'string'), f('description', 'text', { required: false })], relations: [{ name: 'tasks', target: 'Task', kind: 'one-to-many', required: false }] },
      { name: 'Task', description: 'Unit of work with status and due date.', fields: [f('title', 'string'), f('status', 'enum', { enumValues: ['TODO', 'IN_PROGRESS', 'DONE'], default: 'TODO' }), f('dueDate', 'datetime', { required: false })], relations: [{ name: 'project', target: 'Project', kind: 'many-to-one', required: true, onDelete: 'Cascade' }] },
    ],
    pages: [
      { name: 'Projects', route: '/', purpose: 'Project list with progress.', access: 'signed-in' },
      { name: 'Project board', route: '/projects/[id]', purpose: 'Tasks grouped by status.', access: 'signed-in' },
    ],
    journeys: [
      { id: 'create-task', title: 'Create a task', role: 'USER', priority: 'core', goal: 'A member adds work to a project.', steps: ['Sign in', 'Open a project', 'Create a task'], outcome: 'The task appears in the project board after reload.' },
      { id: 'change-task-status', title: 'Change task status', role: 'USER', priority: 'core', goal: 'A member moves a task forward.', steps: ['Open a project', 'Change a task status'], outcome: 'The task shows the new status.' },
    ],
    filters: ['Filter tasks by status'], search: [], dashboard: ['Tasks by status per project'],
    seedData: ['3 projects', '15 tasks across statuses'], tone: 'Focused productivity tool.',
  },
  {
    id: 'inventory',
    label: 'Inventory',
    detect: /\b(inventory|stock|warehouse|suppliers?|sku)\b/i,
    entities: [
      { name: 'Supplier', description: 'Vendor supplying items.', fields: [f('name', 'string'), f('email', 'string', { required: false })], relations: [] },
      { name: 'Item', description: 'Stocked item with SKU and quantity.', fields: [f('sku', 'string', { unique: true }), f('name', 'string'), f('quantity', 'int', { default: '0' }), f('reorderLevel', 'int', { default: '5' })], relations: [{ name: 'supplier', target: 'Supplier', kind: 'many-to-one', required: false, onDelete: 'SetNull' }] },
    ],
    pages: [
      { name: 'Inventory', route: '/', purpose: 'Items with stock levels and low-stock alerts.', access: 'signed-in' },
      { name: 'Item detail', route: '/items/[id]', purpose: 'Adjust stock.', access: 'signed-in' },
    ],
    journeys: [
      { id: 'adjust-stock', title: 'Adjust stock', role: 'USER', priority: 'core', goal: 'Staff records a stock change.', steps: ['Sign in', 'Open an item', 'Change the quantity'], outcome: 'The new quantity is shown after reload.' },
    ],
    filters: ['Filter low-stock items'], search: ['Search items by SKU or name'], dashboard: ['Low-stock count'],
    seedData: ['4 suppliers', '20 items with some below reorder level'], tone: 'Clear operational admin interface.',
  },
];

export function detectDomain(request: string): DomainPack | null {
  let best: { pack: DomainPack; hits: number } | null = null;
  for (const pack of DOMAIN_PACKS) {
    const hits = [...request.matchAll(new RegExp(pack.detect.source, 'gi'))].length;
    if (hits && (!best || hits > best.hits)) best = { pack, hits };
  }
  return best?.pack ?? null;
}
