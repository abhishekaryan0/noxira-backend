import { prisma } from "../config/prisma.js";

export const bootstrapService = {
  async getBootstrapData(opts: {
    isAdmin: boolean;
    customerId?: string;
    workspaceRole?: string;
    teamMemberId?: string;
    teamIds?: string[];
    permissions?: string[];
  }) {
    const customerFilter = opts.customerId ? { customerId: opts.customerId } : {};
    const profileFilter = opts.customerId ? { id: opts.customerId } : {};
    const isAgent = opts.workspaceRole === "AGENT";
    const isManager = opts.workspaceRole === "MANAGER";
    const hasViewAllInbox = Boolean(opts.permissions?.includes("inbox.view_all"));
    const canSeeOrgBilling = !isAgent && !isManager;
    const canSeeCampaigns = !isAgent && !isManager;
    const canSeeContacts = !isAgent;
    const userTeamIds = opts.teamIds && opts.teamIds.length > 0 ? opts.teamIds : ["00000000-0000-0000-0000-000000000000"];

    const channelWhere =
      isAgent || (isManager && !opts.permissions?.includes("channels.view"))
        ? { ...customerFilter, teamAccess: { some: { teamId: { in: userTeamIds } } } }
        : customerFilter;

    const conversationWhere = isAgent
      ? {
          ...customerFilter,
          channel: { teamAccess: { some: { teamId: { in: userTeamIds } } } },
          OR: [
            { assignedToId: opts.teamMemberId || "00000000-0000-0000-0000-000000000000" },
            { assignedTeamId: { in: userTeamIds }, assignedToId: null },
            ...(opts.permissions?.includes("inbox.view_team") ? [{ assignedTeamId: { in: userTeamIds } }] : []),
          ],
        }
      : isManager && !hasViewAllInbox
        ? {
            ...customerFilter,
            OR: [
              { channel: { teamAccess: { some: { teamId: { in: userTeamIds } } } } },
              { assignedTeamId: { in: userTeamIds } },
            ],
          }
        : customerFilter;

    const [
      customers,
      agencies,
      campaigns,
      suppliers,
      routingRules,
      pricing,
      transactions,
      templates,
      contactGroups,
      contacts,
      supportTickets,
      invoices,
      messageLogs,
      senderHeaders,
      whatsappProfiles,
      connectedChannels,
      conversations,
      savedReplies,
      teamMembers,
      broadcastCampaigns,
      activeSub,
    ] = await Promise.all([
      prisma.customerProfile.findMany({
        where: { deletedAt: null, ...profileFilter },
        orderBy: { createdAt: "desc" },
      }),
      opts.isAdmin
        ? prisma.agencyProfile.findMany({ where: { deletedAt: null }, orderBy: { createdAt: "desc" } })
        : Promise.resolve([]),
      canSeeCampaigns
        ? prisma.campaign.findMany({ where: customerFilter, orderBy: { createdAt: "desc" }, take: 100 })
        : Promise.resolve([]),
      opts.isAdmin
        ? prisma.supplier.findMany({ orderBy: { createdAt: "desc" } })
        : Promise.resolve([]),
      opts.isAdmin
        ? prisma.routingRule.findMany({ orderBy: { priority: "asc" } })
        : Promise.resolve([]),
      canSeeOrgBilling ? prisma.pricingConfig.findMany({}) : Promise.resolve([]),
      canSeeOrgBilling
        ? prisma.walletTransaction.findMany({ where: customerFilter, orderBy: { createdAt: "desc" }, take: 200 })
        : Promise.resolve([]),
      prisma.template.findMany({
        where: opts.customerId ? { OR: [{ customerId: opts.customerId }, { customerId: null }] } : {},
        orderBy: { createdAt: "desc" },
      }),
      canSeeContacts
        ? prisma.contactGroup.findMany({
            where: customerFilter,
            include: { _count: { select: { contacts: true } } },
            orderBy: { createdAt: "desc" },
          })
        : Promise.resolve([]),
      canSeeContacts
        ? prisma.contact.findMany({ where: { deletedAt: null, ...customerFilter }, orderBy: { createdAt: "desc" }, take: 100 })
        : Promise.resolve([]),
      prisma.supportTicket.findMany({
        where: customerFilter,
        include: { messages: { orderBy: { createdAt: "asc" } } },
        orderBy: { updatedAt: "desc" },
        take: 50,
      }),
      canSeeOrgBilling
        ? prisma.invoice.findMany({ where: customerFilter, orderBy: { createdAt: "desc" }, take: 50 })
        : Promise.resolve([]),
      canSeeCampaigns
        ? prisma.messageLog.findMany({ where: customerFilter, orderBy: { timestamp: "desc" }, take: opts.isAdmin ? 500 : 150 })
        : Promise.resolve([]),
      canSeeCampaigns
        ? prisma.senderHeader.findMany({ where: customerFilter, orderBy: { createdAt: "desc" } })
        : Promise.resolve([]),
      canSeeCampaigns
        ? prisma.whatsAppProfile.findMany({ where: customerFilter })
        : Promise.resolve([]),
      prisma.connectedChannel.findMany({
        where: channelWhere,
        include: {
          teamAccess: {
            include: { team: { select: { id: true, name: true } } },
          },
        },
        orderBy: { createdAt: "desc" },
      }),
      prisma.conversation.findMany({
        where: conversationWhere,
        include: {
          messages: { orderBy: { createdAt: "desc" }, take: 30 },
          internalNotes: { orderBy: { createdAt: "desc" }, take: 15 },
        },
        orderBy: { lastMessageTime: "desc" },
        take: 50,
      }),
      prisma.savedReply.findMany({ where: customerFilter, orderBy: { createdAt: "desc" }, take: 100 }),
      prisma.teamMember.findMany({ where: { deletedAt: null, ...customerFilter }, orderBy: { createdAt: "desc" }, take: 100 }),
      canSeeCampaigns
        ? prisma.broadcastCampaign.findMany({
            where: customerFilter,
            include: { timeline: { orderBy: { timestamp: "desc" }, take: 10 } },
            orderBy: { createdAt: "desc" },
            take: 50,
          })
        : Promise.resolve([]),
      canSeeOrgBilling && opts.customerId
        ? prisma.subscription.findFirst({
            where: { customerId: opts.customerId, isCurrent: true },
            include: { plan: { select: { key: true, name: true } } },
            orderBy: { createdAt: "desc" },
          })
        : Promise.resolve(null),
    ]);

    return {
      customers: customers.map((c) => ({
        id: c.id,
        businessName: c.businessName,
        ownerName: c.ownerName,
        email: c.email,
        mobile: c.mobile,
        businessCategory: c.businessCategory,
        city: c.city,
        state: c.state,
        gstin: c.gstin || undefined,
        dltEntityId: c.dltEntityId,
        walletBalance: Number(c.walletBalance),
        totalMessages: c.totalMessages,
        accountStatus: c.accountStatus === "PENDING" ? "pending_verification" : c.accountStatus.toLowerCase(),
        registrationDate: c.createdAt.toISOString().split("T")[0],
      })),
      agencies: agencies.map((a) => ({
        id: a.id,
        agencyName: a.agencyName,
        ownerName: a.ownerName,
        email: a.email,
        mobile: a.phone,
        clientsManaged: a.clientCount,
        walletBalance: Number(a.walletBalance),
        customPricing: { smsPromo: 0.12, smsTrans: 0.14, whatsappMarketing: 0.78 },
        accountStatus: a.accountStatus.toLowerCase(),
        joinedDate: a.createdAt.toISOString().split("T")[0],
        managedClientIds: [],
      })),
      campaigns: campaigns.map((c) => ({
        id: c.id,
        campaignName: c.campaignName,
        customerId: c.customerId,
        customerName: c.customerName,
        channel: c.channel,
        messageType: c.messageType,
        totalRecipients: c.totalRecipients,
        delivered: c.delivered,
        failed: c.failed,
        pending: c.pending,
        cost: Number(c.cost),
        status: c.status.toLowerCase(),
        createdDate: c.createdAt.toISOString().split("T")[0],
        scheduledDate: c.scheduledDate?.toISOString(),
        messageContent: c.messageContent,
        senderId: c.senderId || undefined,
        templateId: c.templateId || undefined,
        templateName: c.templateName || undefined,
        mediaUrl: c.mediaUrl || undefined,
      })),
      suppliers: suppliers.map((s) => ({
        id: s.id,
        name: s.name,
        channel: s.channel,
        connectionStatus: s.status,
        costPerMessage: { smsPromo: Number(s.costPerMessage), smsTrans: Number(s.costPerMessage) },
        messageVolume: s.totalMessages,
        successRate: Number(s.successRate),
        failedMessages: s.failedCount,
        apiEndpoint: s.apiEndpoint,
        tps: s.tps,
      })),
      routingRules: routingRules.map((r) => ({
        id: r.id,
        name: r.name,
        channel: r.channel,
        messageType: r.messageType,
        supplierId: r.primarySupplier,
        supplierName: r.primarySupplier,
        priority: r.priority,
        cost: Number(r.ratePerMsg),
        status: r.status,
        fallbackSupplierId: r.fallbackSupplier,
        condition: r.condition || "Default Route",
      })),
      pricing: pricing.map((p) => ({
        channel: p.channel,
        type: p.type,
        supplierCost: Number(p.supplierCost),
        sellingPrice: Number(p.sellingPrice),
        grossContribution: Number(p.grossMargin),
        marginPercent: Number(p.sellingPrice) > 0 ? Math.round((Number(p.grossMargin) / Number(p.sellingPrice)) * 100) : 0,
        description: p.description || p.type,
      })),
      transactions: transactions.map((t) => ({
        id: t.id,
        customerId: t.customerId,
        customerName: "",
        type: t.type.toLowerCase(),
        amount: Number(t.amount),
        previousBalance: Number(t.previousBalance),
        newBalance: Number(t.newBalance),
        reference: t.reference,
        date: t.createdAt.toISOString().split("T")[0],
        channel: t.channel || undefined,
        paymentMethod: t.paymentMethod || undefined,
      })),
      templates: templates.map((t) => ({
        id: t.id,
        name: t.name,
        channel: t.channel,
        category: t.category,
        language: t.language,
        approvalStatus: t.approvalStatus,
        createdDate: t.createdAt.toISOString().split("T")[0],
        content: t.content,
        senderId: t.senderHeader || undefined,
        dltTemplateId: t.dltTemplateId || undefined,
        metaTemplateId: t.metaTemplateId || undefined,
        buttons: t.buttons || undefined,
      })),
      contactGroups: contactGroups.map((g) => ({
        id: g.id,
        customerId: g.customerId,
        name: g.name,
        contactCount: g._count.contacts,
        description: g.description || "",
        createdDate: g.createdAt.toISOString().split("T")[0],
      })),
      contacts: contacts.map((c) => ({
        id: c.id,
        customerId: c.customerId,
        name: c.name,
        mobile: c.mobile,
        email: c.email || "",
        group: c.groupName,
        tags: c.tags,
        smsConsent: c.smsConsent,
        whatsappConsent: c.whatsappConsent,
        dateAdded: c.createdAt.toISOString().split("T")[0],
        isDnd: c.isDnd,
      })),
      supportTickets: supportTickets.map((t) => ({
        id: t.id,
        customerId: t.customerId,
        customerName: t.customerName,
        subject: t.subject,
        category: t.category,
        priority: t.priority,
        status: t.status,
        createdDate: t.createdAt.toISOString().split("T")[0],
        updatedDate: t.updatedAt.toISOString().split("T")[0],
        messages: t.messages.map((m) => ({
          sender: m.sender,
          senderName: m.senderName,
          message: m.message,
          timestamp: m.createdAt.toISOString(),
        })),
      })),
      invoices: invoices.map((i) => ({
        id: i.id,
        invoiceNumber: i.invoiceNumber,
        customerId: i.customerId,
        businessName: i.businessName,
        ownerName: i.ownerName,
        gstin: i.gstin,
        billingAddress: i.billingAddress,
        amount: Number(i.amount),
        gst: Number(i.gst),
        totalAmount: Number(i.totalAmount),
        paymentStatus: i.paymentStatus,
        invoiceDate: i.createdAt.toISOString().split("T")[0],
        description: i.description,
        transactionReference: i.transactionReference,
      })),
      messageLogs: messageLogs.map((m) => ({
        id: m.id,
        customerId: m.customerId,
        customerName: m.customerName,
        channel: m.channel,
        type: "transactional",
        recipient: m.recipient,
        senderId: m.senderId,
        route: m.route,
        cost: Number(m.cost),
        supplierCost: Number(m.supplierCost),
        status: m.status,
        timestamp: m.timestamp.toISOString(),
        errorCode: m.errorCode || undefined,
      })),
      senderHeaders: senderHeaders.map((h) => ({
        id: h.id,
        customerId: h.customerId,
        customerName: h.customerName,
        header: h.header,
        category: h.category,
        dltEntityId: h.dltEntityId,
        dltOperator: h.dltOperator,
        description: h.description || undefined,
        status: h.status.toLowerCase(),
        createdDate: h.createdAt.toISOString().split("T")[0],
      })),
      whatsappProfile: whatsappProfiles[0]
        ? {
            displayName: whatsappProfiles[0].displayName,
            phoneNumber: whatsappProfiles[0].phoneNumber,
            qualityRating: whatsappProfiles[0].qualityRating,
            messagingTier: whatsappProfiles[0].messagingTier,
            verifiedBadge: whatsappProfiles[0].verifiedBadge,
            webhookStatus: whatsappProfiles[0].webhookStatus,
            wabaId: whatsappProfiles[0].wabaId,
            about: whatsappProfiles[0].about || "",
            category: whatsappProfiles[0].category || "",
          }
        : null,
      connectedChannels: connectedChannels.map((c) => ({
        id: c.id,
        customerId: c.customerId,
        channelType: c.channelType.toLowerCase(),
        name: c.name,
        username: c.username || undefined,
        identifier: c.identifier,
        profileImage: c.profileImage || undefined,
        status: c.status.toLowerCase(),
        connectedAt: c.connectedAt.toISOString(),
        lastSyncAt: c.lastSyncAt.toISOString(),
        unreadCount: c.unreadCount,
        totalConversations: c.totalConversations,
        webhookStatus: c.webhookStatus.toLowerCase(),
        autoReplyEnabled: c.autoReplyEnabled,
        defaultRoutingTeamId: c.defaultRoutingTeamId || undefined,
        routingStrategy: c.routingStrategy,
        assignedTeams: (c.teamAccess || []).map((ta) => ({
          id: ta.team.id,
          name: ta.team.name,
          isDefaultRoutingTeam: ta.isDefaultRoutingTeam,
        })),
      })),
      conversations: conversations.map((conv) => ({
        id: conv.id,
        customerId: conv.customerId,
        channelType: conv.channelType.toLowerCase(),
        channelId: conv.channelId,
        customerName: conv.customerName,
        customerAvatar: conv.customerAvatar || undefined,
        customerIdentifier: conv.customerIdentifier,
        customerEmail: conv.customerEmail || undefined,
        customerCity: conv.customerCity || undefined,
        status: conv.status.toLowerCase(),
        priority: conv.priority.toLowerCase(),
        assignedTo: conv.assignedToId || undefined,
        assignedToName: conv.assignedToName || undefined,
        assignedTeamId: conv.assignedTeamId || undefined,
        assignedTeamName: conv.assignedTeamName || undefined,
        tags: conv.tags,
        lastMessage: conv.lastMessage,
        lastMessageTime: conv.lastMessageTime.toISOString(),
        lastMessageSender: conv.lastMessageSender.toLowerCase(),
        unreadCount: conv.unreadCount,
        internalNotes: conv.internalNotes.slice().reverse().map((n) => ({
          id: n.id,
          author: n.author,
          content: n.content,
          createdAt: n.createdAt.toISOString(),
        })),
        messages: conv.messages.slice().reverse().map((m) => ({
          id: m.id,
          conversationId: m.conversationId,
          sender: m.sender.toLowerCase(),
          senderName: m.senderName,
          senderAvatar: m.senderAvatar || undefined,
          content: m.content,
          timestamp: m.createdAt.toISOString(),
          status: m.status.toLowerCase(),
          errorReason: m.errorReason || undefined,
          clientMessageId: m.clientMessageId || undefined,
          channelType: m.channelType.toLowerCase(),
          isInternalNote: m.isInternalNote,
          attachments: m.attachments || undefined,
        })),
        createdAt: conv.createdAt.toISOString(),
      })),
      savedReplies: savedReplies.map((r) => ({
        id: r.id,
        customerId: r.customerId,
        title: r.title,
        shortcut: r.shortcut,
        content: r.content,
        category: r.category.charAt(0) + r.category.slice(1).toLowerCase(),
      })),
      teamMembers: teamMembers.map((m) => ({
        id: m.id,
        customerId: m.customerId,
        name: m.name,
        email: m.email,
        role: m.role.toLowerCase(),
        status: m.status.toLowerCase(),
        avatar: m.avatar || undefined,
        activeChats: m.activeChats,
        channels: m.channels.map((ch) => ch.toLowerCase()),
      })),
      broadcastCampaigns: broadcastCampaigns.map((b) => ({
        id: b.id,
        customerId: b.customerId,
        customerName: b.customerName || undefined,
        campaignName: b.campaignName,
        description: b.description || undefined,
        channels: b.channels.map((ch) => ch.toLowerCase()),
        selectedChannelIds: b.selectedChannelIds,
        audienceType: b.audienceType.toLowerCase(),
        targetCount: b.targetCount,
        excludedCount: b.excludedCount,
        audienceFilter: b.audienceFilter || undefined,
        selectedContactIds: b.selectedContactIds,
        messageContent: b.messageContent,
        fallbackValues: b.fallbackValues || undefined,
        attachments: b.attachments || undefined,
        deliveryType: b.deliveryType.toLowerCase(),
        scheduledTime: b.scheduledTime?.toISOString(),
        sendingSpeed: b.sendingSpeed.toLowerCase(),
        batchIntervalSeconds: b.batchIntervalSeconds,
        batchSize: b.batchSize,
        respect24hWindow: b.respect24hWindow,
        status: b.status.toLowerCase(),
        sent: b.sent,
        delivered: b.delivered,
        read: b.read,
        failed: b.failed,
        queued: b.queued,
        deliveryRate: Number(b.deliveryRate),
        createdDate: b.createdAt.toISOString(),
        startedDate: b.startedDate?.toISOString(),
        completedDate: b.completedDate?.toISOString(),
        channelStats: b.channelStats || undefined,
        timeline: b.timeline.map((t) => ({
          id: t.id,
          timestamp: t.timestamp.toISOString(),
          event: t.event,
          details: t.details,
          type: t.type.toLowerCase(),
        })),
      })),
      activeSubscription: activeSub
        ? {
            id: activeSub.id,
            planKey: activeSub.plan.key,
            planName: activeSub.plan.name,
            status: activeSub.status,
            billingInterval: activeSub.billingInterval,
            currentPeriodEnd: activeSub.currentPeriodEnd.toISOString(),
            trialEnd: activeSub.trialEnd?.toISOString() || null,
            cancelAtPeriodEnd: activeSub.cancelAtPeriodEnd,
          }
        : null,
    };
  },
};
