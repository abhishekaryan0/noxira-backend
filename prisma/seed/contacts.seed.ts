import type { PrismaClient } from "@prisma/client";

const DEMO_GROUPS = [
  { name: "VIP Customers", description: "High-value repeat buyers and enterprise clients" },
  { name: "New Leads", description: "Recent website and social media inquiries" },
  { name: "Existing Customers", description: "Active customers subscribed to updates" },
  { name: "Support Required", description: "Customers with open onboarding or order queries" },
];

const DEMO_CONTACTS = [
  { name: "Ananya Sharma", mobile: "9810100001", email: "ananya.sharma@example.com", group: "VIP Customers", tags: ["VIP", "Existing Customer"] },
  { name: "Vikramaditya Rao", mobile: "9810100002", email: "vikram.rao@example.com", group: "VIP Customers", tags: ["VIP", "Interested"] },
  { name: "Sneha Kulkarni", mobile: "9810100003", email: "sneha.k@example.com", group: "New Leads", tags: ["New Customer", "Interested"] },
  { name: "Kabir Malhotra", mobile: "9810100004", email: "kabir.m@example.com", group: "Existing Customers", tags: ["Existing Customer"] },
  { name: "Divya Krishnan", mobile: "9810100005", email: "divya.krishnan@example.com", group: "Support Required", tags: ["Support Required", "Follow Up"] },
  { name: "Arjun Deshmukh", mobile: "9810100006", email: "arjun.d@example.com", group: "New Leads", tags: ["New Customer", "Follow Up"] },
  { name: "Meera Joshi", mobile: "9810100007", email: "meera.joshi@example.com", group: "VIP Customers", tags: ["VIP", "Existing Customer"] },
  { name: "Siddharth Kapoor", mobile: "9810100008", email: "siddharth.k@example.com", group: "Existing Customers", tags: ["Existing Customer"] },
  { name: "Neha Agarwal", mobile: "9810100009", email: "neha.agarwal@example.com", group: "New Leads", tags: ["New Customer", "Interested"] },
  { name: "Karan Gill", mobile: "9810100010", email: "karan.gill@example.com", group: "Support Required", tags: ["Support Required"] },
  { name: "Pooja Hegde", mobile: "9810100011", email: "pooja.h@example.com", group: "VIP Customers", tags: ["VIP"] },
  { name: "Rahul Dravid", mobile: "9810100012", email: "rahul.d@example.com", group: "Existing Customers", tags: ["Existing Customer"] },
  { name: "Tanvi Shah", mobile: "9810100013", email: "tanvi.shah@example.com", group: "New Leads", tags: ["New Customer"] },
  { name: "Nikhil Kamath", mobile: "9810100014", email: "nikhil.k@example.com", group: "VIP Customers", tags: ["VIP", "Interested"] },
  { name: "Riya Sen", mobile: "9810100015", email: "riya.sen@example.com", group: "Follow Up" === "Follow Up" ? "New Leads" : "New Leads", tags: ["Follow Up", "Interested"] },
  { name: "Manish Tiwari", mobile: "9810100016", email: "manish.t@example.com", group: "Existing Customers", tags: ["Existing Customer"] },
  { name: "Shreya Ghoshal", mobile: "9810100017", email: "shreya.g@example.com", group: "VIP Customers", tags: ["VIP"] },
  { name: "Varun Dhawan", mobile: "9810100018", email: "varun.d@example.com", group: "New Leads", tags: ["New Customer"] },
  { name: "Aditi Rao", mobile: "9810100019", email: "aditi.rao@example.com", group: "Support Required", tags: ["Support Required", "Follow Up"] },
  { name: "Pranav Mistry", mobile: "9810100020", email: "pranav.m@example.com", group: "Existing Customers", tags: ["Existing Customer", "Interested"] },
  { name: "Ishita Dutta", mobile: "9810100021", email: "ishita.d@example.com", group: "New Leads", tags: ["New Customer", "Follow Up"] },
  { name: "Harsh Vardhan", mobile: "9810100022", email: "harsh.v@example.com", group: "Existing Customers", tags: ["Existing Customer"] },
  { name: "Nandini Murthy", mobile: "9810100023", email: "nandini.m@example.com", group: "VIP Customers", tags: ["VIP", "Existing Customer"] },
  { name: "Gaurav Taneja", mobile: "9810100024", email: "gaurav.t@example.com", group: "New Leads", tags: ["Interested"] },
  { name: "Kritika Sanon", mobile: "9810100025", email: "kritika.s@example.com", group: "Support Required", tags: ["Support Required"] },
];

export async function seedDemoContacts(prisma: PrismaClient, customerId: string) {
  const groupMap = new Map<string, string>();
  for (const g of DEMO_GROUPS) {
    const grp = await prisma.contactGroup.upsert({
      where: { customerId_name: { customerId, name: g.name } },
      update: {},
      create: { customerId, name: g.name, description: g.description },
    });
    groupMap.set(g.name, grp.id);
  }

  const contacts = [];
  for (const c of DEMO_CONTACTS) {
    const contact = await prisma.contact.upsert({
      where: { customerId_mobile: { customerId, mobile: c.mobile } },
      update: {},
      create: {
        customerId,
        groupId: groupMap.get(c.group) || null,
        groupName: c.group,
        name: c.name,
        mobile: c.mobile,
        email: c.email,
        tags: c.tags,
        smsConsent: true,
        whatsappConsent: true,
        isDnd: false,
      },
    });
    contacts.push(contact);
  }

  console.log(`✔ Seeded ${DEMO_GROUPS.length} groups and ${contacts.length} demo contacts.`);
  return contacts;
}
