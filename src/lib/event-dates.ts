import type { EventOption } from "./events";

const dateFormat = new Intl.DateTimeFormat("en-US", { dateStyle: "medium", timeZone: "UTC" });
const displayDate = (date: string) => dateFormat.format(new Date(date + "T00:00:00Z"));

export function eventDates({ start_date: start, end_date: end }: Pick<EventOption, "start_date" | "end_date">) {
  if (start && end && start !== end) return `${displayDate(start)} – ${displayDate(end)}`;
  if (start) return displayDate(start);
  if (end) return `Ends ${displayDate(end)}`;
  return null;
}

export function eventOptionLabel(event: EventOption) {
  const dates = eventDates(event);
  return dates ? `${event.name} (${dates})` : event.name;
}
