/**
 * How a message names a listener's endpoint: the number it answers, or its
 * SIP registration. Reads no database, so anything may import it.
 *
 * @param {{ number?: { number: string } | null, registration?: { id: string, name?: string } | null }} instance
 *   a listener row with its `number` and `registration` included
 * @returns {string|null} `+<number>`, `registration <name or id>`, or null when it has neither
 */
export function listenerEndpoint(instance) {
  if (instance?.number?.number) return `+${instance.number.number}`;
  if (instance?.registration) return `registration ${instance.registration.name || instance.registration.id}`;
  return null;
}
