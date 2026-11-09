"use server";

import bcrypt from "bcryptjs";
import crypto from "crypto";
import { revalidatePath } from "next/cache";
import { after } from "next/server";
import { prisma } from "@/lib/prisma";
import { requireTeamUser } from "@/lib/auth";
import { canCreateProjects, canEditField, canManageBrands, canManageCollaborators, canManageTeam, canSeeAll, canViewProject, isAdmin, type Access } from "@/lib/rbac";
import {
  BRIEF_STAGES, CLIENT_REVIEW, DELIVERY_STATUSES, DEPARTMENTS, DEPTS, EDIT_STATUSES, FINAL_APPROVAL,
  PREPRO_STAGES, PRIORITIES, REVISION_ALERT_ROUND, ROLES, SCRIPT_STAGES, SHOOT_STATUSES,
} from "@/lib/constants";
import { forViewer, taskInclude, toTaskDTO, type StorageDTO, type TaskDTO } from "@/lib/dto";
import { notify, onAssigned, onClosed, onFinalApproved, onFirstCutSent, onRevisionAlert } from "@/lib/notify";
import { APP_URL, emailHtml, sendMail } from "@/lib/mailer";
import { runDailyAutomations, type DailyResult } from "@/lib/automations";

const ENUMS: Record<string, readonly string[]> = {
  priority: PRIORITIES,
  dept: DEPTS,
  briefStage: BRIEF_STAGES,
  scriptStage: SCRIPT_STAGES,
  preProStage: PREPRO_STAGES,
  shootStatus: SHOOT_STATUSES,
  editStatus: EDIT_STATUSES,
  clientReview: CLIENT_REVIEW,
  finalApproval: FINAL_APPROVAL,
  deliveryStatus: DELIVERY_STATUSES,
};
const TEXT = new Set(["title", "type", "platform", "notes", "context"]);
const DATES = new Set(["externalDeadline", "internalDeadline", "startAt", "endAt"]);
const REFS = new Set(["brandId", "assigneeId", "storageId"]);
const BOOLS = new Set(["onHold"]);

// Run slow side work (history, notifications, emails) after the response is
// sent, so the person clicking doesn't wait for it.
function later(label: string, fn: () => Promise<unknown>) {
  after(async () => {
    try {
      await fn();
    } catch (e) {
      console.error(`[background] ${label} failed`, e);
    }
  });
}

// Who can see / edit a task, from a loaded row.
type AccessRow = {
  assigneeId: string | null;
  createdById: string | null;
  brandId: string | null;
  collaborators: { id: string }[];
  subtasks: { assigneeId: string | null }[];
};
function access(p: AccessRow): Access {
  return {
    assigneeId: p.assigneeId,
    createdById: p.createdById,
    brandId: p.brandId,
    collaboratorIds: p.collaborators.map((c) => c.id),
    subtaskAssigneeIds: p.subtasks.map((x) => x.assigneeId).filter((x): x is string => !!x),
  };
}
const accessSelect = {
  assigneeId: true,
  createdById: true,
  brandId: true,
  title: true,
  collaborators: { select: { id: true } },
  subtasks: { select: { assigneeId: true } },
} as const;

// Loads a task and checks the person can see it.
async function viewTask(id: string) {
  const [me, p] = await Promise.all([requireTeamUser(), prisma.project.findUnique({ where: { id }, select: accessSelect })]);
  if (!p || !canViewProject(me, access(p))) throw new Error("Not allowed");
  return { me, p };
}

const IST = (d: Date) => d.toLocaleString("en-IN", { timeZone: "Asia/Kolkata", day: "numeric", month: "short", year: "numeric", hour: "numeric", minute: "2-digit" });

// Link to a task for a given person (team members open it from My tasks).
function taskHref(role: string, id: string) {
  return role === "ADMIN" || role === "MANAGER" ? `/projects?task=${id}` : `/my-tasks?task=${id}`;
}

const FIELD_LABEL: Record<string, string> = {
  title: "Title", type: "Type", platform: "Platform", dept: "Dept", priority: "Priority",
  briefStage: "Brief", scriptStage: "Concept / script", preProStage: "Pre-pro", shootStatus: "Shoot",
  editStatus: "Edit status", revisionRound: "Revision round", clientReview: "Client review",
  finalApproval: "Final approval", deliveryStatus: "Delivery", notes: "Notes", context: "Description",
  externalDeadline: "External deadline", internalDeadline: "Due date", brandId: "Brand", assigneeId: "Assignee",
  onHold: "On hold", startAt: "Start", endAt: "End", storageId: "Storage",
};

function coerce(field: string, raw: unknown): unknown {
  if (field in ENUMS) {
    const v = String(raw ?? "");
    if (!ENUMS[field].includes(v)) throw new Error(`Invalid value for ${FIELD_LABEL[field]}`);
    return v;
  }
  if (field === "revisionRound") {
    const n = Number(raw);
    if (!Number.isInteger(n) || n < 0 || n > 10) throw new Error("Invalid revision round");
    return n;
  }
  if (TEXT.has(field)) {
    const v = raw == null ? "" : String(raw).trim();
    if (field === "title" && !v) throw new Error("Title can't be empty");
    return v || null;
  }
  if (DATES.has(field)) {
    if (!raw) return null;
    const d = new Date(String(raw));
    if (isNaN(d.getTime())) throw new Error("Invalid date");
    return d;
  }
  if (REFS.has(field)) return raw ? String(raw) : null;
  if (BOOLS.has(field)) return raw === true || raw === "true";
  throw new Error(`Unknown field ${field}`);
}

function show(v: unknown, field: string) {
  if (v == null || v === "") return "—";
  if (v instanceof Date) return field === "startAt" || field === "endAt" ? IST(v) : v.toISOString().slice(0, 10);
  if (typeof v === "boolean") return v ? "Yes" : "No";
  return String(v).slice(0, 200) + (field === "notes" && String(v).length > 200 ? "…" : "");
}

// Inline edit from any view (list cell, board card, side panel).
export async function updateTask(id: string, patch: Record<string, unknown>): Promise<TaskDTO> {
  const [me, before] = await Promise.all([
    requireTeamUser(),
    prisma.project.findUnique({ where: { id }, include: taskInclude }),
  ]);
  if (!before) throw new Error("Task not found");
  if (!canViewProject(me, access(before))) throw new Error("Not allowed");

  const data: Record<string, unknown> = {};
  for (const [field, raw] of Object.entries(patch)) {
    if (!canEditField(me, field, access(before))) throw new Error(`You can't change ${FIELD_LABEL[field] ?? field}`);
    data[field] = coerce(field, raw);
  }

  // Auto-fills carried over from the Apps Script
  if (typeof data.editStatus === "string") {
    const m = (data.editStatus as string).match(/^External Revision R(\d)/);
    if (m && data.revisionRound === undefined) data.revisionRound = Math.max(before.revisionRound, Number(m[1]));
    if (data.editStatus === "Final Approved" && before.finalApproval !== "Approved" && data.finalApproval === undefined)
      data.finalApproval = "Approved";
    if (data.editStatus === "First Cut Sent" && before.clientReview === "NA" && data.clientReview === undefined)
      data.clientReview = "Pending";
    if (data.editStatus !== before.editStatus) data.statusChangedAt = new Date();
  }
  if (data.deliveryStatus === "Project Closed" && before.deliveryStatus !== "Project Closed") data.closedAt = new Date();
  if (data.deliveryStatus && data.deliveryStatus !== "Project Closed") data.closedAt = null;
  if ("externalDeadline" in data && before.externalDeadline && String(data.externalDeadline) !== String(before.externalDeadline))
    data.extDeadlineChanges = before.extDeadlineChanges + 1;
  if ("internalDeadline" in data && before.internalDeadline && String(data.internalDeadline) !== String(before.internalDeadline))
    data.intDeadlineChanges = before.intDeadlineChanges + 1;
  if (before.assigneeId === me.id) {
    data.lastTeamUpdateAt = new Date();
    data.reminderCount = 0;
  }
  if ("assigneeId" in data && data.assigneeId !== before.assigneeId) {
    data.lastTeamUpdateAt = new Date(); // reminder clock starts at assignment
    data.reminderCount = 0;
  }

  const after = await prisma.project.update({ where: { id }, data, include: taskInclude });

  const changes = Object.keys(patch).filter((f) => show((before as any)[f], f) !== show((after as any)[f], f));
  later("task history + automations", async () => {
  if (changes.length) {
    const names = async (f: string, v: unknown) => {
      if (f === "brandId" && v) return (await prisma.brand.findUnique({ where: { id: String(v) } }))?.name ?? "—";
      if (f === "assigneeId" && v) return (await prisma.user.findUnique({ where: { id: String(v) } }))?.name ?? "—";
      if (f === "storageId" && v) return (await prisma.storage.findUnique({ where: { id: String(v) } }))?.name ?? "—";
      return show(v, f);
    };
    await prisma.activity.createMany({
      data: await Promise.all(
        changes.map(async (f) => ({
          projectId: id,
          actorName: me.name,
          field: FIELD_LABEL[f] ?? f,
          fromValue: await names(f, (before as any)[f]),
          toValue: await names(f, (after as any)[f]),
        })),
      ),
    });
  }

  // On-edit automations
  if (after.assigneeId && after.assigneeId !== before.assigneeId && after.assigneeId !== me.id) await onAssigned(after);
  if (after.editStatus === "First Cut Sent" && before.editStatus !== "First Cut Sent") await onFirstCutSent(after);
  if (after.revisionRound >= REVISION_ALERT_ROUND && before.revisionRound < REVISION_ALERT_ROUND) await onRevisionAlert(after);
  if (after.finalApproval === "Approved" && before.finalApproval !== "Approved") await onFinalApproved(after);
  if (after.deliveryStatus === "Project Closed" && before.deliveryStatus !== "Project Closed") await onClosed(after);
  });

  // No page refresh needed: the screen already shows the change.
  return forViewer(toTaskDTO(after), canSeeAll(me));
}

async function nextCode() {
  const rows = await prisma.project.findMany({ select: { code: true } });
  let max = 0;
  for (const r of rows) {
    const n = Number(r.code.match(/^TBM-(\d+)/)?.[1] ?? 0);
    if (n > max) max = n;
  }
  return `TBM-${String(max + 1).padStart(3, "0")}`;
}

export async function createTask(input: {
  title: string;
  brandId?: string | null;
  assigneeId?: string | null;
  internalDeadline?: string | null;
  externalDeadline?: string | null;
  startAt?: string | null;
  endAt?: string | null;
  storageId?: string | null;
  context?: string | null;
  priority?: string;
  type?: string | null;
  platform?: string | null;
  collaboratorIds?: string[];
}): Promise<TaskDTO> {
  const me = await requireTeamUser();
  if (!canCreateProjects(me)) throw new Error("You can't add tasks");
  const title = input.title?.trim();
  if (!title) throw new Error("Give the task a name");
  const seeAll = canSeeAll(me);
  const collabIds = [...new Set((input.collaboratorIds ?? []).filter(Boolean))];
  // Team members assign tasks to themselves, except inside a brand workspace
  // they belong to, where they can assign anyone (like an Asana project).
  const inWorkspace = !!input.brandId && me.brandIds.includes(input.brandId);
  const assigneeId = seeAll || inWorkspace ? input.assigneeId || (seeAll ? null : me.id) : me.id;
  const when = (v?: string | null) => (v && !isNaN(new Date(v).getTime()) ? new Date(v) : null);
  const p = await prisma.project.create({
    data: {
      code: await nextCode(),
      title,
      brandId: input.brandId || null,
      // Team members add tasks for themselves (like Asana's My tasks)
      assigneeId,
      createdById: me.id,
      collaborators: collabIds.length ? { connect: collabIds.map((id) => ({ id })) } : undefined,
      priority: input.priority && PRIORITIES.includes(input.priority as any) ? input.priority : "Medium",
      type: input.type || null,
      platform: input.platform || null,
      internalDeadline: when(input.internalDeadline),
      startAt: when(input.startAt),
      endAt: when(input.endAt),
      storageId: input.storageId || null,
      context: input.context?.trim() || null,
      externalDeadline: seeAll && input.externalDeadline ? new Date(input.externalDeadline) : null,
      lastTeamUpdateAt: new Date(),
    },
    include: taskInclude,
  });
  later("new task notifications", async () => {
    await prisma.activity.create({ data: { projectId: p.id, actorName: me.name, field: "Created", toValue: p.title } });
    if (p.assigneeId && p.assigneeId !== me.id) await onAssigned(p);
    for (const c of p.collaborators) {
      if (c.id === me.id || c.id === p.assigneeId) continue;
      const u = await prisma.user.findUnique({ where: { id: c.id } });
      if (u) await notify(u.id, `${me.name} added you to ${p.title}`, "You're a collaborator on this task", taskHref(u.role, p.id));
    }
  });
  return forViewer(toTaskDTO(p), seeAll);
}

// Collaborators: they can see the task, comment on it and get its updates.
export async function addCollaborator(projectId: string, userId: string): Promise<TaskDTO> {
  const [me, p, u] = await Promise.all([
    requireTeamUser(),
    prisma.project.findUnique({ where: { id: projectId }, include: taskInclude }),
    prisma.user.findUnique({ where: { id: userId } }),
  ]);
  if (!p) throw new Error("Task not found");
  if (!canManageCollaborators(me, access(p))) throw new Error("Only the assignee, the person who added it, or a manager can add collaborators");
  if (!u || !u.active) throw new Error("That person isn't active");
  const after = await prisma.project.update({
    where: { id: projectId },
    data: { collaborators: { connect: { id: userId } } },
    include: taskInclude,
  });
  later("collaborator added", async () => {
    await prisma.activity.create({ data: { projectId, actorName: me.name, field: "Collaborator", toValue: `Added ${u.name}` } });
    if (u.id !== me.id) await notify(u.id, `${me.name} added you to ${p.title}`, "You're a collaborator on this task", taskHref(u.role, p.id));
  });
  return forViewer(toTaskDTO(after), canSeeAll(me));
}

export async function removeCollaborator(projectId: string, userId: string): Promise<TaskDTO> {
  const [me, p] = await Promise.all([
    requireTeamUser(),
    prisma.project.findUnique({ where: { id: projectId }, include: taskInclude }),
  ]);
  if (!p) throw new Error("Task not found");
  // You can always remove yourself; otherwise the same people who can add.
  if (userId !== me.id && !canManageCollaborators(me, access(p))) throw new Error("Not allowed");
  const after = await prisma.project.update({
    where: { id: projectId },
    data: { collaborators: { disconnect: { id: userId } } },
    include: taskInclude,
  });
  later("collaborator removed", async () => {
    const u = await prisma.user.findUnique({ where: { id: userId } });
    await prisma.activity.create({ data: { projectId, actorName: me.name, field: "Collaborator", toValue: `Removed ${u?.name ?? "someone"}` } });
  });
  return forViewer(toTaskDTO(after), canSeeAll(me));
}

export async function setArchived(id: string, archived: boolean) {
  const me = await requireTeamUser();
  if (!canSeeAll(me)) throw new Error("Not allowed");
  await prisma.project.update({ where: { id }, data: { archived } });
  later("archive history", () =>
    prisma.activity.create({ data: { projectId: id, actorName: me.name, field: archived ? "Moved to Completed" : "Moved back to active" } }),
  );
}

export async function deleteTask(id: string) {
  const me = await requireTeamUser();
  if (!isAdmin(me)) throw new Error("Only admins can delete tasks");
  await prisma.project.delete({ where: { id } });
}

export type UpdateDTO = { id: string; authorId: string | null; authorName: string; body: string; createdAt: string };
export type ActivityDTO = { id: string; actorName: string; field: string; fromValue: string | null; toValue: string | null; createdAt: string };

export type SubtaskDTO = { id: string; title: string; assigneeId: string | null; dueDate: string | null; done: boolean };
export type AttachmentDTO = { id: string; name: string; url: string; mimeType: string | null; iconUrl: string | null; addedByName: string; createdAt: string };
type Thread = { updates: UpdateDTO[]; activity: ActivityDTO[]; subtasks: SubtaskDTO[]; attachments: AttachmentDTO[] };

const subtaskDTO = (x: { id: string; title: string; assigneeId: string | null; dueDate: Date | null; done: boolean }): SubtaskDTO => ({
  id: x.id, title: x.title, assigneeId: x.assigneeId, dueDate: x.dueDate?.toISOString() ?? null, done: x.done,
});
const attachmentDTO = (a: { id: string; name: string; url: string; mimeType: string | null; iconUrl: string | null; addedByName: string; createdAt: Date }): AttachmentDTO => ({
  ...a, createdAt: a.createdAt.toISOString(),
});

export async function getTaskThread(id: string): Promise<Thread> {
  const [me, p, updates, activity, subtasks, attachments] = await Promise.all([
    requireTeamUser(),
    prisma.project.findUnique({ where: { id }, select: accessSelect }),
    prisma.update.findMany({ where: { projectId: id }, orderBy: { createdAt: "asc" } }),
    prisma.activity.findMany({ where: { projectId: id }, orderBy: { createdAt: "desc" }, take: 50 }),
    prisma.subtask.findMany({ where: { projectId: id }, orderBy: [{ position: "asc" }, { createdAt: "asc" }] }),
    prisma.attachment.findMany({ where: { projectId: id }, orderBy: { createdAt: "asc" } }),
  ]);
  if (!p || !canViewProject(me, access(p))) throw new Error("Not allowed");
  return {
    updates: updates.map((u) => ({ id: u.id, authorId: u.authorId, authorName: u.authorName, body: u.body, createdAt: u.createdAt.toISOString() })),
    // Team members don't see client-deadline changes in the history either
    activity: activity
      .filter((a) => canSeeAll(me) || a.field !== "External deadline")
      .map((a) => ({ ...a, createdAt: a.createdAt.toISOString() })),
    subtasks: subtasks.map(subtaskDTO),
    attachments: attachments.map(attachmentDTO),
  };
}

// ---------- Subtasks ----------
export async function addSubtask(projectId: string, input: { title: string; assigneeId?: string | null; dueDate?: string | null }): Promise<SubtaskDTO> {
  const { me, p } = await viewTask(projectId);
  const title = input.title?.trim();
  if (!title) throw new Error("Give the subtask a name");
  const count = await prisma.subtask.count({ where: { projectId } });
  const st = await prisma.subtask.create({
    data: {
      projectId,
      title,
      assigneeId: input.assigneeId || null,
      dueDate: input.dueDate ? new Date(input.dueDate) : null,
      position: count,
    },
  });
  later("subtask added", async () => {
    await prisma.activity.create({ data: { projectId, actorName: me.name, field: "Subtask", toValue: `Added "${title}"` } });
    if (st.assigneeId && st.assigneeId !== me.id) await notifySubtask(st.assigneeId, me.name, title, p.title, projectId);
  });
  return subtaskDTO(st);
}

async function notifySubtask(userId: string, by: string, title: string, taskTitle: string, projectId: string) {
  const u = await prisma.user.findUnique({ where: { id: userId } });
  if (!u || !u.active) return;
  const href = taskHref(u.role, projectId);
  await notify(u.id, `${by} gave you a subtask: ${title}`, `On ${taskTitle}`, href);
  await sendMail(
    u.email,
    `☑️ New subtask — ${title}`,
    emailHtml({ heading: "You have a new subtask", intro: `${by} assigned you "${title}" on ${taskTitle}.`, cta: { label: "Open task", href: `${APP_URL}${href}` } }),
  );
}

export async function updateSubtask(
  id: string,
  patch: { title?: string; assigneeId?: string | null; dueDate?: string | null; done?: boolean },
): Promise<SubtaskDTO> {
  const before = await prisma.subtask.findUnique({ where: { id } });
  if (!before) throw new Error("Subtask not found");
  const { me, p } = await viewTask(before.projectId);
  const data: Record<string, unknown> = {};
  if (patch.title !== undefined) {
    if (!patch.title.trim()) throw new Error("Subtask name can't be empty");
    data.title = patch.title.trim();
  }
  if (patch.assigneeId !== undefined) data.assigneeId = patch.assigneeId || null;
  if (patch.dueDate !== undefined) data.dueDate = patch.dueDate ? new Date(patch.dueDate) : null;
  if (patch.done !== undefined) data.done = !!patch.done;
  const st = await prisma.subtask.update({ where: { id }, data });
  later("subtask updated", async () => {
    if (patch.done !== undefined && patch.done !== before.done)
      await prisma.activity.create({ data: { projectId: st.projectId, actorName: me.name, field: "Subtask", toValue: `${st.done ? "Completed" : "Reopened"} "${st.title}"` } });
    if (st.assigneeId && st.assigneeId !== before.assigneeId && st.assigneeId !== me.id)
      await notifySubtask(st.assigneeId, me.name, st.title, p.title, st.projectId);
  });
  return subtaskDTO(st);
}

export async function deleteSubtask(id: string) {
  const st = await prisma.subtask.findUnique({ where: { id } });
  if (!st) return;
  const { me } = await viewTask(st.projectId);
  await prisma.subtask.delete({ where: { id } });
  later("subtask deleted", () =>
    prisma.activity.create({ data: { projectId: st.projectId, actorName: me.name, field: "Subtask", toValue: `Removed "${st.title}"` } }),
  );
}

// ---------- Attachments (Google Drive files or any link) ----------
export async function addAttachments(
  projectId: string,
  files: { name: string; url: string; mimeType?: string | null; iconUrl?: string | null }[],
): Promise<AttachmentDTO[]> {
  const { me } = await viewTask(projectId);
  const clean = files
    .map((f) => ({ name: (f.name || f.url).trim().slice(0, 200), url: f.url.trim(), mimeType: f.mimeType ?? null, iconUrl: f.iconUrl ?? null }))
    .filter((f) => /^https?:\/\//i.test(f.url));
  if (!clean.length) throw new Error("Paste a link that starts with https://");
  const rows = await prisma.$transaction(
    clean.map((f) => prisma.attachment.create({ data: { projectId, ...f, addedByName: me.name } })),
  );
  later("attachments added", () =>
    prisma.activity.create({ data: { projectId, actorName: me.name, field: "Attachment", toValue: `Added ${rows.map((r) => r.name).join(", ")}`.slice(0, 200) } }),
  );
  return rows.map(attachmentDTO);
}

export async function deleteAttachment(id: string) {
  const a = await prisma.attachment.findUnique({ where: { id } });
  if (!a) return;
  const { me } = await viewTask(a.projectId);
  await prisma.attachment.delete({ where: { id } });
  later("attachment removed", () =>
    prisma.activity.create({ data: { projectId: a.projectId, actorName: me.name, field: "Attachment", toValue: `Removed ${a.name}` } }),
  );
}

// ---------- Storage names (hard drives / folders) ----------
export async function createStorage(name: string): Promise<StorageDTO> {
  await requireTeamUser();
  const n = name.trim();
  if (!n) throw new Error("Give the storage a name");
  const existing = await prisma.storage.findFirst({ where: { name: { equals: n, mode: "insensitive" } } });
  if (existing) return { id: existing.id, name: existing.name };
  const s = await prisma.storage.create({ data: { name: n } });
  return { id: s.id, name: s.name };
}

export async function deleteStorage(id: string) {
  const me = await requireTeamUser();
  if (!isAdmin(me)) throw new Error("Only admins can remove storage names");
  await prisma.storage.delete({ where: { id } });
  revalidatePath("/brands");
}

// ---------- Brand workspace members ----------
export async function addBrandMember(brandId: string, userId: string) {
  const me = await requireTeamUser();
  if (!canSeeAll(me) && !me.brandIds.includes(brandId)) throw new Error("Only workspace members or admins can add people");
  const [u, brand] = await Promise.all([prisma.user.findUnique({ where: { id: userId } }), prisma.brand.findUnique({ where: { id: brandId } })]);
  if (!u || !u.active || !brand) throw new Error("Not found");
  await prisma.brand.update({ where: { id: brandId }, data: { members: { connect: { id: userId } } } });
  later("workspace member added", async () => {
    if (u.id === me.id) return;
    await notify(u.id, `${me.name} added you to the ${brand.name} workspace`, "You can now see all its tasks", `/brands/${brandId}`);
  });
  revalidatePath("/", "layout");
}

export async function removeBrandMember(brandId: string, userId: string) {
  const me = await requireTeamUser();
  if (!canSeeAll(me) && userId !== me.id) throw new Error("Only admins and managers can remove other people");
  await prisma.brand.update({ where: { id: brandId }, data: { members: { disconnect: { id: userId } } } });
  revalidatePath("/", "layout");
}

// Comments (Asana-style). Everyone on the task is notified; @Name mentions
// notify (and email) that person and add them as a collaborator so they can
// open the task. Commenting also makes you a collaborator.
export async function addUpdate(projectId: string, body: string): Promise<UpdateDTO> {
  const text = body.trim();
  if (!text) throw new Error("Write something first");
  const [me, p] = await Promise.all([
    requireTeamUser(),
    prisma.project.findUnique({ where: { id: projectId }, include: taskInclude }),
  ]);
  if (!p || !canViewProject(me, access(p))) throw new Error("Not allowed");
  const u = await prisma.update.create({ data: { projectId, authorId: me.id, authorName: me.name, body: text } });

  // Collaborators, notifications and emails happen after the reply.
  later("comment notifications", async () => {

  const people = await prisma.user.findMany({ where: { active: true } });
  const lower = text.toLowerCase();
  const mentioned = people.filter((x) => x.id !== me.id && lower.includes("@" + x.name.toLowerCase()));

  const existing = new Set(p.collaborators.map((c) => c.id));
  const toConnect = [
    ...mentioned.filter((x) => !existing.has(x.id) && x.id !== p.assigneeId),
    ...(me.id !== p.assigneeId && me.id !== p.createdById && !existing.has(me.id) ? [me] : []),
  ];
  await prisma.project.update({
    where: { id: projectId },
    data: {
      ...(toConnect.length ? { collaborators: { connect: [...new Set(toConnect.map((x) => x.id))].map((id) => ({ id })) } } : {}),
      ...(p.assigneeId === me.id ? { lastTeamUpdateAt: new Date(), reminderCount: 0 } : {}),
    },
  });

  // Notify everyone on the task (except me); mentions get a stronger note + email.
  const snippet = text.length > 120 ? text.slice(0, 117) + "…" : text;
  const followers = new Set<string>([p.assigneeId ?? "", p.createdById ?? "", ...existing].filter(Boolean));
  const mentionedIds = new Set(mentioned.map((x) => x.id));
  for (const id of followers) {
    if (id === me.id || mentionedIds.has(id)) continue;
    const f = people.find((x) => x.id === id);
    if (f) await notify(f.id, `${me.name} commented on ${p.title}`, snippet, taskHref(f.role, p.id));
  }
  for (const m of mentioned) {
    await notify(m.id, `${me.name} mentioned you on ${p.title}`, snippet, taskHref(m.role, p.id));
    await sendMail(
      m.email,
      `💬 ${me.name} mentioned you on ${p.title}`,
      emailHtml({
        heading: `${me.name} mentioned you`,
        intro: `On "${p.title}"${p.brand ? ` (${p.brand.name})` : ""}:\n\n${text}`,
        cta: { label: "Open task", href: `${APP_URL}${taskHref(m.role, p.id)}` },
      }),
    );
  }
  });

  return { id: u.id, authorId: u.authorId, authorName: u.authorName, body: u.body, createdAt: u.createdAt.toISOString() };
}

export async function deleteUpdate(id: string) {
  const me = await requireTeamUser();
  const u = await prisma.update.findUnique({ where: { id } });
  if (!u) return;
  if (u.authorId !== me.id && !isAdmin(me)) throw new Error("You can only delete your own comments");
  await prisma.update.delete({ where: { id } });
}

export async function markAllNotificationsRead() {
  const me = await requireTeamUser();
  await prisma.notification.updateMany({ where: { userId: me.id, read: false }, data: { read: true } });
  revalidatePath("/", "layout");
}

// ───────────────────────── Team (TEAM REGISTRY) ─────────────────────────

function randomHash() {
  return bcrypt.hash(crypto.randomBytes(24).toString("hex"), 10);
}

export async function createTeamUser(input: { name: string; email: string; role: string; department: string }) {
  const me = await requireTeamUser();
  if (!canManageTeam(me)) throw new Error("Only admins can add people");
  const name = input.name.trim();
  const email = input.email.trim().toLowerCase();
  if (!name || !email.includes("@")) return { error: "Name and a valid email are required." };
  if (!ROLES.includes(input.role as any)) return { error: "Pick a role." };
  if (!DEPARTMENTS.includes(input.department as any)) return { error: "Pick a department." };
  if (await prisma.user.findUnique({ where: { email } })) return { error: "Someone with that email already exists." };
  if (await prisma.client.findUnique({ where: { email } })) return { error: "That email is already a client login." };
  await prisma.user.create({
    data: { name, email, role: input.role, department: input.department, passwordHash: await randomHash() },
  });
  // Welcome mail (old "tab created + email sent")
  await sendMail(
    email,
    "Your TBM project tracker is ready",
    emailHtml({
      heading: `Welcome, ${name.split(" ")[0]}`,
      intro: "You've been added to the TBM Post Production tracker. Sign in with this Google account to see the tasks assigned to you, update their status and drop your notes and links.",
      cta: { label: "Open my tasks", href: `${APP_URL}/my-tasks` },
    }),
  );
  revalidatePath("/team");
  return { ok: true };
}

export async function updateTeamUser(id: string, patch: { role?: string; department?: string; active?: boolean; name?: string }) {
  const me = await requireTeamUser();
  if (!canManageTeam(me)) throw new Error("Only admins can change people");
  if (id === me.id && (patch.role && patch.role !== "ADMIN" || patch.active === false))
    throw new Error("You can't demote or deactivate yourself");
  const data: Record<string, unknown> = {};
  if (patch.role !== undefined) {
    if (!ROLES.includes(patch.role as any)) throw new Error("Invalid role");
    data.role = patch.role;
  }
  if (patch.department !== undefined) {
    if (!DEPARTMENTS.includes(patch.department as any)) throw new Error("Invalid department");
    data.department = patch.department;
  }
  if (patch.active !== undefined) data.active = patch.active;
  if (patch.name !== undefined && patch.name.trim()) data.name = patch.name.trim();
  await prisma.user.update({ where: { id }, data });
  revalidatePath("/", "layout");
}

export async function setTeamUserPassword(id: string, password: string | null) {
  const me = await requireTeamUser();
  if (!canManageTeam(me)) throw new Error("Only admins can set passwords");
  if (password !== null && password.length < 8) throw new Error("Use at least 8 characters");
  await prisma.user.update({
    where: { id },
    data: { passwordHash: password === null ? await randomHash() : await bcrypt.hash(password, 10) },
  });
}

export async function deleteTeamUser(id: string) {
  const me = await requireTeamUser();
  if (!canManageTeam(me)) throw new Error("Only admins can remove people");
  if (id === me.id) throw new Error("You can't remove yourself");
  // Their tasks become unassigned (onDelete: SetNull), history stays.
  await prisma.user.delete({ where: { id } });
  revalidatePath("/", "layout");
}

// ───────────────────────── Brands (BRAND REGISTRY) ─────────────────────────

export async function createBrand(input: { name: string; pocName?: string; pocEmail?: string; color?: string }) {
  const me = await requireTeamUser();
  if (!canManageBrands(me)) throw new Error("Only admins can add brands");
  const name = input.name.trim();
  if (!name) return { error: "Brand name is required." };
  if (await prisma.brand.findFirst({ where: { name: { equals: name, mode: "insensitive" } } })) return { error: "That brand already exists." };
  const color = /^#[0-9a-f]{6}$/i.test(input.color ?? "") ? input.color! : "#5b3fd1";
  await prisma.brand.create({
    data: { name, pocName: input.pocName?.trim() || null, pocEmail: input.pocEmail?.trim().toLowerCase() || null, color },
  });
  revalidatePath("/", "layout");
  return { ok: true };
}

export async function updateBrand(id: string, patch: { name?: string; pocName?: string; pocEmail?: string; color?: string }) {
  const me = await requireTeamUser();
  if (!canManageBrands(me)) throw new Error("Only admins can edit brands");
  const data: Record<string, unknown> = {};
  if (patch.name?.trim()) data.name = patch.name.trim();
  if (patch.pocName !== undefined) data.pocName = patch.pocName.trim() || null;
  if (patch.pocEmail !== undefined) data.pocEmail = patch.pocEmail.trim().toLowerCase() || null;
  if (patch.color && /^#[0-9a-f]{6}$/i.test(patch.color)) data.color = patch.color;
  await prisma.brand.update({ where: { id }, data });
  revalidatePath("/", "layout");
}

export async function deleteBrand(id: string) {
  const me = await requireTeamUser();
  if (!canManageBrands(me)) throw new Error("Only admins can delete brands");
  const count = await prisma.project.count({ where: { brandId: id } });
  if (count) throw new Error(`This brand still has ${count} task(s). Move or delete them first.`);
  await prisma.brand.delete({ where: { id } });
  revalidatePath("/", "layout");
}

// Brand POC login (replaces "brand sheet created + POC emailed").
export async function createClientLogin(input: { brandId: string; name: string; email: string; password: string }) {
  const me = await requireTeamUser();
  if (!canManageBrands(me)) throw new Error("Only admins can add client logins");
  const email = input.email.trim().toLowerCase();
  if (!input.name.trim() || !email.includes("@")) return { error: "Name and a valid email are required." };
  if (input.password.length < 8) return { error: "Password must be at least 8 characters." };
  if ((await prisma.client.findUnique({ where: { email } })) || (await prisma.user.findUnique({ where: { email } })))
    return { error: "That email already has a login." };
  const brand = await prisma.brand.findUnique({ where: { id: input.brandId } });
  if (!brand) return { error: "Brand not found." };
  await prisma.client.create({
    data: { brandId: brand.id, name: input.name.trim(), email, passwordHash: await bcrypt.hash(input.password, 10) },
  });
  await sendMail(
    email,
    `${brand.name} × TBM — your content tracker is live`,
    emailHtml({
      heading: `${brand.name} × TBM`,
      intro: `Hi ${input.name.trim().split(" ")[0]}, your live content tracker is ready. Sign in as a Client with ${email} to see where every piece of content is. Your TBM point of contact will share your password.`,
      cta: { label: "Open your tracker", href: `${APP_URL}/login` },
      footer: "The Bored Monkey Studio",
    }),
  );
  revalidatePath("/brands");
  return { ok: true };
}

export async function deleteClientLogin(id: string) {
  const me = await requireTeamUser();
  if (!canManageBrands(me)) throw new Error("Only admins can remove client logins");
  await prisma.client.delete({ where: { id } });
  revalidatePath("/brands");
}

// "Run now" on the Automations page (admins). Same code the 8 AM cron runs.
export async function runAutomationsNow(): Promise<DailyResult> {
  const me = await requireTeamUser();
  if (!isAdmin(me)) throw new Error("Only admins can run automations");
  // Preview only: emails the admin digest to the person clicking; changes nothing.
  const r = await runDailyAutomations(`Preview by ${me.name}`, { weekly: true, preview: { email: me.email, name: me.name } });
  revalidatePath("/", "layout");
  return r;
}

// "Send test email" on the Automations page — goes to the admin clicking it.
export async function sendTestEmail(): Promise<{ ok: boolean; message: string }> {
  const me = await requireTeamUser();
  if (!isAdmin(me)) throw new Error("Only admins can send test emails");
  if (!process.env.SMTP_HOST) return { ok: false, message: "SMTP_HOST is empty in .env. Fill in the SMTP lines and restart the app." };
  const r = await sendMail(
    me.email,
    "✅ TBM Post Prod Panel — test email",
    emailHtml({
      heading: "Email is working",
      intro: `This is a test from the Post Prod Panel. Reminders, assignment emails and client updates will be sent from ${process.env.SMTP_FROM || process.env.SMTP_USER}.`,
      cta: { label: "Open the panel", href: `${APP_URL}/home` },
    }),
  );
  return r.ok
    ? { ok: true, message: `Sent to ${me.email}. Check your inbox (and spam).` }
    : { ok: false, message: `Couldn't send: ${r.error}` };
}

// ---------- Favorites (starred projects in the sidebar) ----------
export async function toggleFavorite(brandId: string, on: boolean) {
  const me = await requireTeamUser();
  await prisma.user.update({
    where: { id: me.id },
    data: { favorites: on ? { connect: { id: brandId } } : { disconnect: { id: brandId } } },
  });
  revalidatePath("/", "layout");
}

// ---------- New project (brand workspace), like Asana's "+" ----------
const PROJECT_COLORS = ["#f06a6a", "#f1bd6c", "#5da283", "#4ecbc4", "#4573d2", "#8d84e8", "#e362e3", "#fd612c", "#aecf55"];
export async function createProject(input: { name: string; color?: string }): Promise<{ id: string }> {
  const me = await requireTeamUser();
  const name = input.name?.trim();
  if (!name) throw new Error("Give the project a name");
  const exists = await prisma.brand.findFirst({ where: { name: { equals: name, mode: "insensitive" } } });
  if (exists) throw new Error(`"${exists.name}" already exists. Ask a member or an admin to add you to it.`);
  const color = input.color && /^#[0-9a-f]{6}$/i.test(input.color) ? input.color : PROJECT_COLORS[Math.floor(Math.random() * PROJECT_COLORS.length)];
  const b = await prisma.brand.create({
    data: { name, color, members: { connect: { id: me.id } }, favoritedBy: { connect: { id: me.id } } },
  });
  revalidatePath("/", "layout");
  return { id: b.id };
}

// ---------- Goals ----------
const GOAL_STATUSES = ["On track", "At risk", "Off track", "Achieved"];
export async function createGoal(input: { title: string; ownerId?: string | null; brandId?: string | null; dueDate?: string | null }) {
  const me = await requireTeamUser();
  if (!canSeeAll(me)) throw new Error("Only admins and managers can add goals");
  const title = input.title?.trim();
  if (!title) throw new Error("Give the goal a name");
  await prisma.goal.create({
    data: { title, ownerId: input.ownerId || me.id, brandId: input.brandId || null, dueDate: input.dueDate ? new Date(input.dueDate) : null },
  });
  revalidatePath("/goals");
}

export async function updateGoal(id: string, patch: { title?: string; ownerId?: string | null; dueDate?: string | null; progress?: number; status?: string; notes?: string }) {
  const me = await requireTeamUser();
  const g = await prisma.goal.findUnique({ where: { id } });
  if (!g) throw new Error("Goal not found");
  if (!canSeeAll(me) && g.ownerId !== me.id) throw new Error("Only the goal owner or a manager can update it");
  const data: Record<string, unknown> = {};
  if (patch.title !== undefined && patch.title.trim()) data.title = patch.title.trim();
  if (patch.ownerId !== undefined && canSeeAll(me)) data.ownerId = patch.ownerId || null;
  if (patch.dueDate !== undefined) data.dueDate = patch.dueDate ? new Date(patch.dueDate) : null;
  if (patch.progress !== undefined) data.progress = Math.max(0, Math.min(100, Math.round(Number(patch.progress) || 0)));
  if (patch.status !== undefined && GOAL_STATUSES.includes(patch.status)) data.status = patch.status;
  if (patch.notes !== undefined) data.notes = patch.notes.trim() || null;
  if (data.progress === 100 && !data.status) data.status = "Achieved";
  await prisma.goal.update({ where: { id }, data });
  revalidatePath("/goals");
}

export async function deleteGoal(id: string) {
  const me = await requireTeamUser();
  if (!canSeeAll(me)) throw new Error("Only admins and managers can delete goals");
  await prisma.goal.delete({ where: { id } });
  revalidatePath("/goals");
}
