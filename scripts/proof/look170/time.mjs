// Every picture shows the same clock: 16:30 UTC on the day of the run.
export function storyTime(now = new Date()) {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), 16, 30, 0));
}
