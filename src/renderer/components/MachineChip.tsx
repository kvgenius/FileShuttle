import Icon from './Icon';
import { assignLocationColors, type MachineRef } from '../utils/pathLocation';

/**
 * The small colored label that says a section runs on another machine than its job. The color is the machine's own,
 * the same one its folders get on the Jobs page and in the editor (see utils/pathLocation).
 */
export default function MachineChip({
  name,
  color,
  title,
}: {
  name: string;
  /** The machine's color number (.loc-0 ... .loc-7); omit for the plain look. */
  color?: number;
  title?: string;
}) {
  return (
    <span className={`machine-chip${color === undefined ? '' : ` loc loc-${color}`}`} title={title ?? `Runs on ${name}`}>
      <Icon name="machine" size={12} />
      {name}
    </span>
  );
}

/** The chip for one machine of a list, colored as everywhere else; null when the machine is not in the list. */
export function chipForMachine(machines: readonly MachineRef[], machineId: string | null | undefined): { name: string; color: number } | null {
  const machine = machines.find((m) => m.id === machineId);
  if (!machine) return null;
  const color = assignLocationColors([...machines], []).get(`machine:${machine.id}`);
  return { name: machine.name, color: color ?? 0 };
}
