const hourMs = 60 * 60 * 1_000;

export function appointmentReminderWindow(now: Date) {
  return { after: new Date(now.getTime() + 23 * hourMs), through: new Date(now.getTime() + 24 * hourMs) };
}
