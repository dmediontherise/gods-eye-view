export const NYSDOT511_OVERLAY_SOURCE_ID = 'nysdot511';

const CATEGORY_COLORS = Object.freeze({
  Incident: '#ef4444',
  Closure: '#f97316',
  Construction: '#eab308',
  Restriction: '#a855f7',
  'Special Event': '#3b82f6',
});
const NEUTRAL_COLOR = '#94a3b8';

/** Return a distinct CSS hex color for each NYSDOT 511 event category. */
export function categoryColor(category) {
  if (
    typeof category === 'string' &&
    Object.hasOwn(CATEGORY_COLORS, category)
  ) {
    return CATEGORY_COLORS[category];
  }
  return NEUTRAL_COLOR;
}

function formatTime(ms) {
  if (!Number.isFinite(ms)) return null;
  return new Date(ms).toISOString();
}

/** Build a card title and detail lines for a normalized NYSDOT 511 event. */
export function describeEvent(event) {
  const title = event?.code || event?.category || 'Disruption';
  const lines = [];

  const roadParts = [];
  if (event?.road) roadParts.push(String(event.road));
  if (event?.direction) roadParts.push(String(event.direction));
  if (roadParts.length > 0) lines.push(roadParts.join(' · '));

  const laneParts = [];
  if (event?.lanesAffected != null) {
    laneParts.push(`${event.lanesAffected} lane(s)`);
  }
  if (event?.laneImpact) laneParts.push(String(event.laneImpact));
  if (laneParts.length > 0) lines.push(laneParts.join(' · '));

  const startFormatted = formatTime(event?.startTime);
  if (startFormatted) lines.push(`Starts ${startFormatted}`);

  const endFormatted = formatTime(event?.endTime);
  lines.push(endFormatted ? `Ends ${endFormatted}` : 'No end time');

  return { title, lines };
}

export function formatAge(ms) {
  if (!Number.isFinite(ms) || ms < 0) return '';
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  return `${hours}h`;
}

export function formatAgoMinutes(ms) {
  if (!Number.isFinite(ms) || ms < 0) return '0m ago';
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  return `${hours}h ago`;
}
