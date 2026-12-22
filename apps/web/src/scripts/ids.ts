/** How charts name the scripts on them. */

const PREFIX = 'script_';
export const scriptIndicatorId = (id: string): string => `${PREFIX}${id}`;
/** The script an indicator on a chart stands for, or `null` for one of the catalog. */
export const scriptIdOf = (indicatorId: string): string | null => (indicatorId.startsWith(PREFIX) ? indicatorId.slice(PREFIX.length) : null);

export const newScriptId = (): string => crypto.randomUUID().replaceAll('-', '').slice(0, 16);
export const isScriptId = (id: string): boolean => /^[a-z0-9]{1,40}$/.test(id);
