import { lastFolder } from '../utils/format';

/** Which machine a path is on: the legend's label and a color index (.loc-N). */
export interface PathPlace {
  label: string;
  color: number;
}

/**
 * A folder path that shows in full where there is room and only its last folder on a phone. With `place` it is
 * tinted in that machine's color, so a step between two machines shows two colors.
 */
export default function PathText({ path, empty, place }: { path: string; empty?: string; place?: PathPlace }) {
  if (!path) return <span className="path muted">{empty ?? ''}</span>;
  return (
    <span
      className={place ? `path loc loc-${place.color}` : 'path'}
      title={place ? `${path}\nOn ${place.label}` : path}
      data-place={place?.label}
    >
      <span className="path-full">{path}</span>
      <span className="path-short">{lastFolder(path)}</span>
    </span>
  );
}
