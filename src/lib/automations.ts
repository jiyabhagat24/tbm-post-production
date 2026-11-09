import { prisma } from "@/lib/prisma";
import { APP_URL, emailHtml, sendMail, type EmailSection } from "@/lib/mailer";
import { adminUsers, notify } from "@/lib/notify";
import { taskInclude } from "@/lib/dto";
import { BOARD_COLUMNS, boardColumn, computeDelay, computeStage, daysBetween, isDone, startOfToday, waitingOn } from "@/lib/status";
import {
  ARCHIVE_AFTER_DAYS, BRAND_NUDGE_DAYS, DEADLINE_ALERT_DAYS, ESCALATE_AFTER, STALE_DAYS,
} from "@/lib/constants";
import { fmtDate } from "@/lib/utils";

// Daily automations (8:00 AM IST). ONE email per person per day:
//  • Team member: "Your day" digest — tasks that need an update + deadlines
//    coming up + subtasks due. Nothing is CC'd to admins any more.
//  • Admin: one "Daily digest" — their own tasks, people who haven't updated
//    for 3+ days (escalations), everything late, and on Mondays the weekly report.
//  • Brand clients: one nudge per brand listing every cut waiting on them.
//  Also auto-archives projects closed 30+ days ago.
// Emails go out at most once per day; "Run now" sends only a preview to the
// admin who clicked it.

export type DailyResult = {
  reminders: number; escalated: number; deadlineAlerts: number; brandNudges: number; archived: number; weekly: boolean;
  digests: number; skipped?: string;
};

type Row = Awaited<ReturnType<typeof loadProjects>>[number];
const loadProjects = () => prisma.project.findMany({ where: { archived: false }, include: taskInclude });
const PR: Record<string, number> = { High: 0, Medium: 1, Low: 2 };
const byPriority = (a: Row, b: Row) =>
  (PR[a.priority] ?? 1) - (PR[b.priority] ?? 1) || (a.internalDeadline?.getTime() ?? 9e15) - (b.internalDeadline?.getTime() ?? 9e15);
const statusOf = (p: Row) => BOARD_COLUMNS.find((c) => c.key === boardColumn(p))?.label ?? computeStage(p).label;

// IST midnight today, as a Date
function istMidnight(now: Date) {
  const ist = new Date(now.toLocaleString("en-US", { timeZone: "Asia/Kolkata" }));
  const offset = ist.getTime() - now.getTime();
  ist.setHours(0, 0, 0, 0);
  return new Date(ist.getTime() - offset);
}

// opts.preview = "Run now": nothing is changed and only one preview digest is
// emailed, to that admin.
export async function runDailyAutomations(
  source: string,
  opts: { weekly?: boolean; preview?: { email: string; name: string } } = {},
): Promise<DailyResult> {
  const now = new Date();
  const today = startOfToday(now);
  const admins = await adminUsers();
  const adminIds = new Set(admins.map((a) => a.id));
  const result: DailyResult = { reminders: 0, escalated: 0, deadlineAlerts: 0, brandNudges: 0, archived: 0, weekly: false, digests: 0 };
  const preview = opts.preview;

  // Once a day only: if today's scheduled run already emailed, don't email again.
  if (!preview) {
    const ran = await prisma.automationRun.findFirst({
      where: { createdAt: { gte: istMidnight(now) }, result: { contains: '"digests"' }, NOT: { result: { contains: '"skipped"' } } },
    });
    if (ran) {
      result.skipped = "Today's digests were already sent";
      await prisma.automationRun.create({ data: { source, result: JSON.stringify(result) } });
      return result;
    }
  }

  const projects = await loadProjects();
  // On-hold tasks are paused: no reminders or deadline alerts.
  const active = projects.filter((p) => !isDone(p) && !p.onHold);

  // ── Tasks that need an update (no update for STALE_DAYS+) ──
  const staleCutoff = new Date(now.getTime() - STALE_DAYS * 86_400_000);
  const stale = active.filter((p) => p.assignee?.active && waitingOn(p) !== "BRAND" && (p.lastTeamUpdateAt ?? p.updatedAt) <= staleCutoff);
  if (!preview && stale.length)
    await prisma.project.updateMany({ where: { id: { in: stale.map((p) => p.id) } }, data: { reminderCount: { increment: 1 } } });
  const level = (p: Row) => p.reminderCount + (preview ? 0 : 1);

  // ── Deadlines coming up ──
  const horizon = new Date(today);
  horizon.setDate(today.getDate() + DEADLINE_ALERT_DAYS);
  const dueSoon = active.filter((p) => p.assignee?.active && p.internalDeadline && p.internalDeadline >= today && p.internalDeadline <= horizon);

  // ── Subtasks due (today or late), per person ──
  const subtasks = await prisma.subtask.findMany({
    where: { done: false, assigneeId: { not: null }, dueDate: { lte: horizon }, project: { archived: false } },
    include: { project: { select: { title: true, onHold: true } } },
  });

  const when = (d: Date) => {
    const n = daysBetween(today, d);
    return n === 0 ? "today" : n === 1 ? "tomorrow" : n < 0 ? `${-n}d late` : `in ${n}d`;
  };

  // ── Personal sections, grouped by person ──
  type Personal = { stale: Row[]; due: Row[]; subs: typeof subtasks };
  const personal = new Map<string, Personal>();
  const get = (id: string) => personal.get(id) ?? (personal.set(id, { stale: [], due: [], subs: [] }), personal.get(id)!);
  for (const p of stale) get(p.assigneeId!).stale.push(p);
  for (const p of dueSoon) get(p.assigneeId!).due.push(p);
  for (const st of subtasks) if (!st.project.onHold) get(st.assigneeId!).subs.push(st);

  const users = await prisma.user.findMany({ where: { id: { in: [...personal.keys(), ...adminIds] }, active: true } });
  const userById = new Map(users.map((u) => [u.id, u]));

  const personalSections = (id: string): EmailSection[] => {
    const x = personal.get(id);
    if (!x) return [];
    return [
      {
        title: `Needs your update (${x.stale.length})`,
        intro: "No update for a day or more. Change the status or post a comment and these stop.",
        head: ["Task", "Brand", "Status", "Due"],
        rows: [...x.stale].sort(byPriority).map((p) => [p.title, p.brand?.name ?? "—", statusOf(p), p.internalDeadline ? `${fmtDate(p.internalDeadline)} (${when(p.internalDeadline)})` : "—"]),
      },
      {
        title: `Due in the next ${DEADLINE_ALERT_DAYS} days (${x.due.length})`,
        head: ["Task", "Brand", "Status", "Due"],
        rows: [...x.due].sort(byPriority).map((p) => [p.title, p.brand?.name ?? "—", statusOf(p), `${fmtDate(p.internalDeadline)} (${when(p.internalDeadline!)})`]),
      },
      {
        title: `Subtasks due (${x.subs.length})`,
        head: ["Subtask", "On task", "Due"],
        rows: x.subs.map((st) => [st.title, st.project.title, `${fmtDate(st.dueDate)} (${when(st.dueDate!)})`]),
      },
    ];
  };

  // ── 1. Team members: one "Your day" email each ──
  if (!preview) {
    for (const [id, x] of personal) {
      if (adminIds.has(id)) continue; // admins get it inside their digest
      const u = userById.get(id);
      if (!u) continue;
      const maxLevel = Math.max(0, ...x.stale.map(level));
      const parts = [
        x.stale.length && `${x.stale.length} need${x.stale.length === 1 ? "s" : ""} an update`,
        x.due.length && `${x.due.length} due soon`,
        x.subs.length && `${x.subs.length} subtask${x.subs.length === 1 ? "" : "s"} due`,
      ].filter(Boolean);
      const subject = `${maxLevel >= ESCALATE_AFTER ? "🚨" : x.stale.length ? "🔔" : "☀️"} Your day: ${parts.join(" · ")}`;
      await sendMail(
        u.email,
        subject,
        emailHtml({
          heading: `Good morning ${u.name.split(" ")[0]}, here's your day`,
          intro:
            maxLevel >= ESCALATE_AFTER
              ? "Some of these haven't been updated for a few days, so the admins can see them in their daily digest."
              : maxLevel === ESCALATE_AFTER - 1
                ? "If there's no update by tomorrow, the admins will see these in their daily digest."
                : undefined,
          sections: personalSections(id),
          cta: { label: "Open my tasks", href: `${APP_URL}/my-tasks` },
        }),
      );
      await notify(u.id, subject, undefined, "/my-tasks");
      result.digests++;
      if (x.stale.length) result.reminders++;
      if (x.due.length) result.deadlineAlerts++;
    }
  }

  // ── 2. Admins: one "Daily digest" each ──
  const escalated = stale.filter((p) => level(p) >= ESCALATE_AFTER && !adminIds.has(p.assigneeId!));
  result.escalated = new Set(escalated.map((p) => p.assigneeId)).size;
  const late = active
    .map((p) => ({ p, d: computeDelay(p) }))
    .filter((x) => x.d)
    .sort((a, b) => b.d!.days - a.d!.days);
  const teamDueToday = active.filter((p) => p.internalDeadline && daysBetween(today, p.internalDeadline) === 0);

  const istDay = new Date(now.toLocaleString("en-US", { timeZone: "Asia/Kolkata" })).getDay();
  const weekly = istDay === 1 || !!opts.weekly;
  const weeklySection = (): EmailSection[] => {
    if (!weekly) return [];
    const weekAgo = new Date(now.getTime() - 7 * 86_400_000);
    const delivered = projects.filter((p) => isDone(p) && p.updatedAt > weekAgo);
    const weekEnd = new Date(today);
    weekEnd.setDate(today.getDate() + 7);
    const dueWeek = active.filter((p) => p.internalDeadline && p.internalDeadline >= today && p.internalDeadline <= weekEnd);
    return [
      {
        title: "📊 Weekly report",
        head: ["", ""],
        rows: [
          ["Active tasks", String(active.length)],
          ["Late", String(late.length)],
          ["Delivered in the last 7 days", String(delivered.length)],
          ["Due this week", String(dueWeek.length)],
        ],
      },
    ];
  };

  const adminDigest = (adminId: string) => {
    const sections: EmailSection[] = [
      ...personalSections(adminId).map((x) => ({ ...x, title: `Your tasks · ${x.title}` })),
      {
        title: `🚨 No update for ${ESCALATE_AFTER}+ days (${escalated.length})`,
        intro: "Their assignees have had a reminder every day.",
        head: ["Task", "Assignee", "Brand", "Reminders"],
        rows: [...escalated]
          .sort((a, b) => level(b) - level(a))
          .map((p) => [p.title, p.assignee?.name ?? "—", p.brand?.name ?? "—", `#${level(p)}`]),
      },
      {
        title: `Late (${late.length})`,
        head: ["Task", "Assignee", "Brand", "Days late"],
        rows: late.slice(0, 25).map(({ p, d }) => [p.title, p.assignee?.name ?? "Unassigned", p.brand?.name ?? "—", String(d!.days)]),
      },
      {
        title: `Due today across the team (${teamDueToday.length})`,
        head: ["Task", "Assignee", "Brand", "Status"],
        rows: teamDueToday.map((p) => [p.title, p.assignee?.name ?? "Unassigned", p.brand?.name ?? "—", statusOf(p)]),
      },
      ...weeklySection(),
    ];
    return sections;
  };

  const adminTargets = preview ? [{ id: [...adminIds][0] ?? "", email: preview.email, name: preview.name }] : admins;
  for (const a of adminTargets) {
    const sections = adminDigest(admins.find((x) => x.email === a.email)?.id ?? a.id);
    if (!sections.some((x) => x.rows.length)) continue; // nothing to say today
    const istDate = now.toLocaleDateString("en-IN", { weekday: "short", day: "numeric", month: "short", timeZone: "Asia/Kolkata" });
    const counts = [
      escalated.length && `${escalated.length} not updated`,
      late.length && `${late.length} late`,
      teamDueToday.length && `${teamDueToday.length} due today`,
    ].filter(Boolean);
    await sendMail(
      a.email,
      `${preview ? "[Preview] " : ""}📋 Daily digest · ${istDate}${counts.length ? ` · ${counts.join(" · ")}` : ""}`,
      emailHtml({
        heading: `Good morning ${a.name.split(" ")[0]}, here's today in post-production`,
        intro: preview ? "This is a preview from the Run now button. Nothing was changed and no one else was emailed." : undefined,
        sections,
        cta: { label: "Open dashboard", href: `${APP_URL}/home` },
      }),
    );
    result.digests++;
  }
  result.weekly = weekly;

  if (preview) {
    // What the real run would send
    result.reminders = [...personal.entries()].filter(([id, x]) => !adminIds.has(id) && x.stale.length).length;
    result.deadlineAlerts = [...personal.entries()].filter(([id, x]) => !adminIds.has(id) && x.due.length).length;
    return result;
  }

  // ── 3. Brand nudge: one email per brand listing every cut waiting on them ──
  const waiting = new Map<string, { p: Row; days: number }[]>();
  for (const p of active) {
    if (!p.brandId || !(p.editStatus === "First Cut Sent" || p.editStatus === "In Review")) continue;
    const days = daysBetween(p.statusChangedAt, today);
    if (days < BRAND_NUDGE_DAYS || days % BRAND_NUDGE_DAYS !== 0) continue;
    waiting.set(p.brandId, [...(waiting.get(p.brandId) ?? []), { p, days }]);
  }
  for (const [brandId, list] of waiting) {
    const clients = await prisma.client.findMany({ where: { brandId } });
    const to = [...new Set<string>(clients.map((c) => c.email))]; // client logins only
    if (!to.length) continue;
    await sendMail(
      to,
      `👀 ${list.length === 1 ? `Waiting for your feedback: ${list[0].p.title}` : `${list.length} videos waiting for your feedback`}`,
      emailHtml({
        heading: "A gentle nudge",
        intro: "These are with you for review. Whenever you get a chance, please share your feedback with your TBM point of contact so we can keep things moving.",
        head: ["Video", "With you for"],
        rows: list.map(({ p, days }) => [p.title, `${days} days`]),
        cta: { label: "Open your tracker", href: `${APP_URL}/portal` },
        footer: "The Bored Monkey Studio",
      }),
    );
    result.brandNudges++;
  }

  // ── 4. Auto-archive ──
  const archiveBefore = new Date(now.getTime() - ARCHIVE_AFTER_DAYS * 86_400_000);
  const arch = await prisma.project.updateMany({
    where: { archived: false, deliveryStatus: "Project Closed", closedAt: { lt: archiveBefore } },
    data: { archived: true },
  });
  result.archived = arch.count;

  await prisma.automationRun.create({ data: { source, result: JSON.stringify(result) } });
  return result;
}
