import type { Block } from './shared';

const dateLabel = new Intl.DateTimeFormat('es-ES', { dateStyle: 'long', timeZone: 'UTC' });

function dayKey(date: Date) {
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${date.getFullYear()}-${month}-${day}`;
}

export function completionDays(blocks: Block[]) {
  const dated = blocks.map(block => {
    // PostgreSQL can return a space separator and an offset such as +00.
    const iso = block.completedAt?.replace(' ', 'T').replace(/([+-]\d{2})$/, '$1:00');
    const time = iso ? Date.parse(iso) : NaN;
    return { block, time: Number.isFinite(time) ? time : -Infinity };
  });
  dated.sort((a, b) => b.time - a.time);

  const days = new Map<string, Block[]>();
  for (const { block, time } of dated) {
    const day = time === -Infinity ? '' : dayKey(new Date(time));
    const group = days.get(day);
    if (group) group.push(block);
    else days.set(day, [block]);
  }
  return days;
}

export function completionDayLabels(now = new Date()) {
  const today = dayKey(now);
  const yesterday = dayKey(new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1));
  return (day: string) => {
    if (day === today) return 'Hoy';
    if (day === yesterday) return 'Ayer';
    return day ? dateLabel.format(new Date(day)) : 'Sin fecha';
  };
}
