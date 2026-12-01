/**
 * How a message names a listener's endpoint: the number it answers, or its
 * SIP registration. Reads no database, so anything may import it.
 *
 * @param {{ number?: { number: string } | null, registration?: { id: string, name?: string } | null }} instance
 *   a listener row with its `number` and `registration` included
 * @param {{ withoutIds?: boolean }} [opts] `withoutIds`: name a registration that has no name as
 *   `a registration with no name`, not by its id
 * @returns {string|null} `+<number>`, `registration <name or id>`, or null when it has neither
 */
export function listenerEndpoint(instance, { withoutIds = false } = {}) {
  if (instance?.number?.number) return `+${instance.number.number}`;
  if (instance?.registration) {
    if (!instance.registration.name && withoutIds) return 'a registration with no name';
    return `registration ${instance.registration.name || instance.registration.id}`;
  }
  return null;
}
