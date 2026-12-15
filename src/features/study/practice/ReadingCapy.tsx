/** The shelf's capy with an open book, for workspace practice. */
export function ReadingCapy({ className }: { className: string }) {
  return (
    <svg
      aria-hidden
      className={className}
      fill="none"
      strokeLinecap="round"
      strokeLinejoin="round"
      viewBox="0 0 230 150"
    >
      <ellipse
        cx="113"
        cy="132"
        fill="currentColor"
        opacity=".13"
        rx="106"
        ry="8"
      />
      <g fill="currentColor" opacity=".6">
        <path d="M43 41q1 9 8 10-7 1-8 10-1-9-8-10 7-1 8-10M182 17q1 12 10 13-9 1-10 13-2-12-10-13 8-1 10-13M15 83q1 7 6 8-5 0-6 7-1-7-6-7 5-1 6-8" />
        <circle cx="205" cy="63" r="2.5" />
        <circle cx="71" cy="23" r="2" />
      </g>
      <g stroke="#79513e" strokeWidth="2.5">
        <path
          d="M73 127Q47 104 69 70Q72 33 114 31Q154 25 162 70Q187 93 169 128Z"
          fill="#cc8654"
        />
        <path
          d="M75 51C60 35 77 23 90 39M138 36C148 18 164 31 153 48"
          fill="#ae6845"
        />
        <path
          d="M72 66Q75 36 114 35Q145 31 155 64Q165 92 124 100Q67 106 72 66Z"
          fill="#e7ac70"
          stroke="none"
        />
        <path
          d="M68 81Q67 64 85 60Q110 53 117 73Q123 91 100 93Q70 98 68 81Z"
          fill="#a96745"
          stroke="none"
        />
        <path
          d="M81 71l4-1m12 0 4 1m-17 11q5 4 9 0 5 4 10 0"
          stroke="#512f2a"
          strokeWidth="3"
        />
        <path
          d="M79 57q4 5 8 0m36 0q5 5 10 0"
          stroke="#442c25"
          strokeWidth="3.5"
        />
        <ellipse cx="140" cy="69" fill="#ed9077" rx="8" ry="4" stroke="none" />
        <circle
          cx="110"
          cy="22"
          fill="#ffaa34"
          r="14"
          stroke="#c67827"
          strokeWidth="2"
        />
        <path
          d="M109 10q4-12 19-6-5 9-19 6"
          fill="#6fa96d"
          stroke="#518455"
          strokeWidth="1.8"
        />
        <path d="M101 20q1-4 5-5" stroke="#ffda87" />
      </g>
      <g strokeWidth="2">
        <path d="M154 116h60q-4 7 0 14h-60z" fill="#fff6de" stroke="#7963ba" />
        <path
          d="M159 99h45q6 0 6 8t-6 8h-45q4-8 0-16z"
          fill="#68b5ac"
          stroke="#40847b"
        />
        <path d="M161 103h34v8h-34" fill="#fff6de" />
        <path d="M183 107v12l4-3 4 3v-12" fill="#dc715c" />
        <path d="M166 123h33" stroke="#e8d4b8" />
        <path
          d="M38 90Q67 79 99 101Q118 80 158 85l-9 38H51z"
          fill="#fff9eb"
          stroke="#a7917b"
        />
        <path d="M53 90l26 5m33 2q17-9 33-8" stroke="#dfcbb3" />
        <path
          d="M29 93Q68 87 97 104Q120 89 163 89l-9 39q-28-2-55 7-23-8-57-4Z"
          fill="#9b8be1"
          stroke="#594891"
          strokeWidth="2.5"
        />
        <path d="M97 104l2 30m-7-31 1 29m11-30 1 30" stroke="#7964bf" />
        <path d="M48 104l21 2m51-2 19-3" stroke="#cec3ff" strokeWidth="3" />
        <path
          d="M44 108q-11-6-15 3t13 12q13 0 11-8-1-4-9-7m114-2q14-6 14 4t-16 12q-10-1-8-8 1-4 10-8"
          fill="#e7aa6e"
          stroke="#79513e"
          strokeWidth="2.5"
        />
      </g>
    </svg>
  );
}
