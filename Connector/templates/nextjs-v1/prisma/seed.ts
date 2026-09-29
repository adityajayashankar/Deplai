import { PrismaClient, Role } from '@prisma/client';
import bcrypt from 'bcryptjs';

const prisma = new PrismaClient();

/** Preview accounts are provided by the preview environment only; source never contains credentials. */
async function seedPreviewAccounts() {
  const accounts = [
    { email: process.env.DEPLAI_PREVIEW_ADMIN_EMAIL, password: process.env.DEPLAI_PREVIEW_ADMIN_PASSWORD, role: Role.ADMIN, name: 'Preview Admin' },
    { email: process.env.DEPLAI_PREVIEW_USER_EMAIL, password: process.env.DEPLAI_PREVIEW_USER_PASSWORD, role: Role.USER, name: 'Preview Customer' },
  ];
  for (const account of accounts) {
    if (!account.email || !account.password) continue;
    const passwordHash = await bcrypt.hash(account.password, 10);
    await prisma.user.upsert({
      where: { email: account.email.toLowerCase() },
      update: { passwordHash, role: account.role, name: account.name },
      create: { email: account.email.toLowerCase(), passwordHash, role: account.role, name: account.name },
    });
  }
}

async function seedPreviewData() {
  // Product preview data is added here by the data model task.
}

async function main() {
  await seedPreviewAccounts();
  await seedPreviewData();
}

main()
  .then(() => prisma.$disconnect())
  .catch(async (error) => {
    console.error(error);
    await prisma.$disconnect();
    process.exit(1);
  });
