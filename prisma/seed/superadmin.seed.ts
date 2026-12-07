import bcrypt from "bcrypt";
import type { PrismaClient } from "@prisma/client";

export async function seedSuperadmin(prisma: PrismaClient) {
  const email = (process.env.ADMIN_EMAIL || "admin@noxira.in").toLowerCase().trim();
  const password = process.env.ADMIN_PASSWORD || "Admin@123456";
  const name = process.env.ADMIN_NAME || "Super Administrator";

  const passwordHash = await bcrypt.hash(password, 12);

  const superadmin = await prisma.user.upsert({
    where: { email },
    update: {},
    create: {
      email,
      passwordHash,
      name,
      role: "SUPER_ADMIN",
      status: "ACTIVE",
    },
    select: {
      id: true,
      email: true,
      name: true,
      role: true,
      status: true,
    },
  });

  console.log("✔ Superadmin ready:", superadmin.email);
  return superadmin;
}
