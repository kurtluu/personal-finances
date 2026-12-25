import EventDetails from "./event-details";

export default async function EventPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return <EventDetails key={id} id={id} />;
}
