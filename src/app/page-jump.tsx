import { pageSize } from "./inbox-data.ts";

interface Props {
  page: number;
  total: number;
  label: string;
  move: (page: number) => void;
}

export function PageJump({ page, total, label, move }: Props) {
  const count = Math.ceil(total / pageSize);
  if (count < 2) return null;
  const pages = Array.from({ length: count }, (_, i) => i + 1);
  const first = (page - 1) * pageSize + 1;
  const last = Math.min(page * pageSize, total);
  return (
    <div className="page-jump">
      <span role="status">{first}–{last} of {total} {label}</span>
      <select aria-label={`${label} page`} value={page} onChange={e => move(Number(e.target.value))}>
        {pages.map(number => (
          <option key={number} value={number}>Page {number} of {count}</option>
        ))}
      </select>
    </div>
  );
}
