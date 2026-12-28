const drawings = {
  inbox: "M3 13 6.5 4h11L21 13v5a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z M3 13h5l1.5 3h5l1.5-3h5",
  reports: "M6 3h9l4 4v12a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2z M14 3v5h5 M8 16v-3m4 3v-6m4 6v-2",
  lab: "M9 3h6m-5 0v7l-6 9q-1 2 2 2h12q3 0 2-2l-6-9V3 M7 15h10",
  guide: "M12 6C9 4 6 4 2 5v14c4-1 7-1 10 1 3-2 6-2 10-1V5c-4-1-7-1-10 1Zm0 0v14",
  moon: "M20.5 14A9 9 0 0 1 10 3.5 9 9 0 1 0 20.5 14Z",
  sun: "M17 12a5 5 0 1 1-10 0 5 5 0 1 1 10 0M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.5 1.5m11 11L19 19M5 19l1.5-1.5m11-11L19 5",
  arrow: "M4 12h16m-7-7 7 7-7 7",
  lock: "M7 10V8a5 5 0 0 1 10 0v2M6 10h12q2 0 2 2v7q0 2-2 2H6q-2 0-2-2v-7q0-2 2-2Zm6 4v3",
  close: "M6 6l12 12M6 18 18 6",
  refresh: "M20 10a8 8 0 0 0-14-4L3 9m0-5v5h5M4 14a8 8 0 0 0 14 4l3-3m0 5v-5h-5",
  store: "M3 10 5 4h14l2 6m-18 0a3 3 0 0 0 6 0 3 3 0 0 0 6 0 3 3 0 0 0 6 0M5 13v7h14v-7m-9 7v-4h4v4",
  plane: "M3 10 21 3l-7 18-4-7-7-4Zm7 4L21 3",
  box: "M12 2 3 7v10l9 5 9-5V7L12 2Zm0 20V12L3 7m9 5 9-5M7.5 4.5l9 5",
  log: "M6 4h12v17l-3-2-3 2-3-2-3 2V4Zm3 5h6m-6 4h4",
  chevron: "m6 14 6-6 6 6",
  signal: "M2 12h5l3-8 4 16 3-8h5",
};

export function Icon({ name, size = 18 }: { name: keyof typeof drawings; size?: number }) {
  return (
    <svg aria-hidden="true" width={size} height={size} viewBox="0 0 24 24" fill="none"
      stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
      <path d={drawings[name]} />
    </svg>
  );
}

export function Wordmark() {
  return (
    <strong className="wordmark">
      <svg aria-hidden="true" width="38" height="36" viewBox="0 0 40 38">
        <path d="M1 33 16 5Q20-2 24 5l4 7-12 21Z" fill="#1267e2" />
        <path d="m20 21 8-9 11 21H27Z" fill="#0643ac" />
        <path d="m4 28 29-12-13 11-2 7Z" fill="#6dd8ff" />
        <path d="M4 28 33 16 13 31Z" fill="#ecfaff" />
      </svg>
      Aplogs
    </strong>
  );
}
