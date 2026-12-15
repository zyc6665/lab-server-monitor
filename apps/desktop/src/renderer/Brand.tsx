export function Mark({ mini = false }: { mini?: boolean }): React.JSX.Element {
  return <img className={mini ? 'll-mark mini' : 'll-mark'} src="./liaolab.png" alt="" draggable={false} />;
}

const routes = [
  'M-20 261H62L160 310H252', 'M12 352H92L176 310H255', 'M42 424L124 383H168L246 344',
  'M142 454L205 423H247L310 391', 'M0 217H48L117 251H235', 'M73 180L173 230H241',
];

function ServerLayer(): React.JSX.Element {
  return <g className="core-layer">
    <path d="M-130 0 0 65 130 0V35L0 100 -130 35Z" fill="url(#chassis)" stroke="var(--rim)" />
    <path d="M-130 0 0 65 130 0 0 -65Z" fill="url(#crystal)" stroke="var(--rim)" strokeWidth="1.6" />
    <path d="M-112 0 0 56 112 0 0 -56Z" fill="none" stroke="white" opacity=".5" />
    <path d="M-130 29 0 94 130 29" stroke="var(--photon)" strokeWidth="2" fill="none" />
    <g transform="matrix(1 .5 0 1 -124 11)">
      <rect width="116" height="17" rx="3" fill="#031934" />
      <path d="M5 8.5h79" stroke="#4b7398" strokeWidth="10" strokeDasharray="1.5 2.5" />
      <path d="M92 8h19" stroke="var(--photon)" strokeWidth="4" strokeDasharray="4 3" className="core-led" />
    </g>
    <g transform="matrix(1 -.5 0 1 8 69)">
      <rect width="116" height="17" rx="3" fill="#051531" />
      <path d="M5 8.5h106" stroke="#2965a3" strokeWidth="9" strokeDasharray="3 2" />
      <path d="M5 8.5h56" stroke="var(--photon)" strokeWidth="9" strokeDasharray="3 2" className="core-led" />
    </g>
  </g>;
}

export function ClusterCore({ busy }: { busy: boolean }): React.JSX.Element {
  return <div className="ll-core" aria-hidden="true" data-busy={busy || undefined}>
    <svg viewBox="0 0 640 500" fill="none">
      <defs>
        <linearGradient id="chassis">
          <stop stopColor="#1764c5" /><stop offset=".49" stopColor="#094485" />
          <stop offset=".5" stopColor="#041c46" /><stop offset="1" stopColor="#0a3066" />
        </linearGradient>
        <linearGradient id="crystal" x2=".9" y2=".65">
          <stop stopColor="#0244ac" /><stop offset=".45" stopColor="#2086ef" />
          <stop offset=".8" stopColor="#4ae2ff" /><stop offset="1" stopColor="#bdfeff" />
        </linearGradient>
        <linearGradient id="projection" x2="0" y2="1">
          <stop stopColor="var(--beam)" stopOpacity="0" />
          <stop offset="1" stopColor="var(--beam)" stopOpacity=".36" />
        </linearGradient>
        <pattern id="core-board" width="56" height="28" patternUnits="userSpaceOnUse">
          <path d="M0 0L56 28M0 28L56 0" stroke="currentColor" strokeOpacity=".19" strokeWidth=".8" />
          <circle cx="28" cy="14" r="1.2" fill="currentColor" opacity=".6" />
        </pattern>
      </defs>
      <path d="M-140 312 320 82 780 312 320 542Z" fill="url(#core-board)" />
      {[false, true].map(mirror => <g key={String(mirror)} transform={mirror ? 'translate(640) scale(-1 1)' : undefined} stroke="currentColor">
        {routes.map(path => <g key={path}>
          <path d={path} opacity=".42" />
          <path d={path} className="core-flow" pathLength="100" strokeDasharray="7 93" strokeWidth="2.4" />
        </g>)}
        <g fill="currentColor">
          <circle cx="12" cy="352" r="2" /><circle cx="42" cy="424" r="2" />
          <circle cx="142" cy="454" r="2" /><circle cx="73" cy="180" r="2" />
        </g>
        <path d="M74 109h16m-8-8v16M111 401h12m-6-6v12M47 282h11m-5-5v10" />
        <path d="M130 251V141L213 99V49M209 352V202M101 307V205" strokeDasharray="2 5" opacity=".45" />
        <g className="core-particles" fill="currentColor">
          <circle cx="130" cy="195" r="2" /><circle cx="213" cy="72" r="2" /><circle cx="101" cy="246" r="2" />
        </g>
      </g>)}
      <g transform="translate(320 308) scale(1 .5)" stroke="currentColor">
        <circle r="242" strokeDasharray="1 7" strokeWidth="9" opacity=".6" />
        <circle r="226" opacity=".45" />
        <circle r="217" className="core-orbit" strokeDasharray="142 22 6 20 4 260" strokeWidth="4" />
        <circle r="194" strokeDasharray="2 12" strokeWidth="2" />
      </g>
      <path d="M146 307 320 220 494 307 320 394Z" fill="var(--bg-elevated)" stroke="currentColor" strokeWidth="2" />
      <path d="M146 307v12l174 87 174-87v-12l-174 87Z" fill="url(#chassis)" stroke="currentColor" />
      <path d="M164 307 320 229 476 307 320 385Z" fill="var(--accent-soft)" stroke="currentColor" />
      <path d="M190 37V308L320 373 450 308V37Z" fill="url(#projection)" />
      <g transform="translate(320 215)"><ServerLayer /></g>
      <g transform="translate(320 154)"><ServerLayer /></g>
      <g transform="translate(320 93)">
        <ServerLayer />
        <g className="core-logo">
          <path d="M-45 -15 -22 -27 -22 7 22 -4 44 7 -11 23 -45 6Z" fill="#fff" />
        </g>
      </g>
    </svg>
    <div className="core-caption"><strong>LiaoLab</strong><span>实验室服务器系统</span></div>
  </div>;
}
