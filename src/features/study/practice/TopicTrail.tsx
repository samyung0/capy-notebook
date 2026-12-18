import { memo, useId } from 'react';
import type { SummaryTopic } from '@/api/types';
import { cn } from '@/lib/cn';

// One panorama per topic. The camera on a tile follows the learner, while
// the topic page fits the whole road, including both endpoints.
const width = 1620;
const windowWidth = 810;
const start = 104;
const finish = width - 115;

const landscapes = [
  {
    far: '#508989',
    grass: '#407955',
    hill: '#99bf65',
    horizon: '#fff1c9',
    name: 'alpine',
    near: '#174849',
    peak: '#89acbf',
    shadow: '#456f90',
    sky: '#6abde5',
    snow: '#fff9ea',
    trees: '#23595b',
    water: '#8accc5',
  },
  {
    far: '#cc6444',
    grass: '#b25236',
    hill: '#e69448',
    horizon: '#ffe5a7',
    name: 'canyon',
    near: '#542635',
    peak: '#ed9659',
    shadow: '#b45339',
    sky: '#ed856c',
    snow: '#ffcc89',
    trees: '#8b3935',
    water: '#f2a368',
  },
  {
    far: '#785397',
    grass: '#54417d',
    hill: '#966da2',
    horizon: '#f8a3b0',
    name: 'moon',
    near: '#201c45',
    peak: '#9468ac',
    shadow: '#52418a',
    sky: '#302967',
    snow: '#ffdbdc',
    trees: '#393266',
    water: '#a285c2',
  },
  {
    far: '#adc761',
    grass: '#82a84b',
    hill: '#d9d566',
    horizon: '#fff7bd',
    name: 'valley',
    near: '#204e46',
    peak: '#aed0b2',
    shadow: '#75a599',
    sky: '#71ccc9',
    snow: '#fff4cd',
    trees: '#477646',
    water: '#b8dbb8',
  },
] as const;

function sceneSeed(key: string) {
  let seed = 0;
  for (const c of key) seed = (Math.imul(31, seed) + c.charCodeAt(0)) >>> 0;
  return seed;
}

const road = (x: number) =>
  245 +
  21 * Math.cos(x / 112) +
  9 * Math.sin(x / 55) -
  Math.max(0, x - 1190) * 0.16;
const route = Array.from({ length: 121 }, (_, i) => {
  const x = start + ((finish - start) * i) / 120;
  return `${Math.round(x)},${Math.round(road(x))}`;
}).join(' ');
const ridge = (x: number) =>
  186 + 17 * Math.sin(x / 108) + 13 * Math.cos(x / 61);
const hill = (x: number) => road(x) - 29 + 6 * Math.cos(x / 66);
const edge = (x: number) => 312 + 8 * Math.cos(x / 75) + 6 * Math.sin(x / 36);
function outline(y: (x: number) => number) {
  return `M0 420 ${Array.from({ length: 172 }, (_, i) => `${i * 10} ${Math.round(y(i * 10))}`).join(' ')} V420Z`;
}
const bank = outline(ridge);
const meadow = outline(hill);
const bushes = outline(edge);
const mountains = outline(
  (x) =>
    122 + 18 * Math.sin(x / 53) + 8 * Math.cos(x / 18) + 6 * Math.sin(x / 7)
);

export function TopicTrail({
  topic,
  full = false,
}: {
  topic: SummaryTopic;
  full?: boolean;
}) {
  const total = topic.asked + topic.unattempted;
  const progress = total ? topic.right / total : 0;
  const x = start + (finish - start) * progress;
  const seed = sceneSeed(topic.topicId ?? topic.group);
  const offset = full ? 0 : (width - windowWidth) * progress;
  return (
    <div
      aria-hidden
      className={cn(
        'overflow-hidden',
        full
          ? '@[650px]:aspect-[1620/336] aspect-[3.5] rounded-card'
          : 'aspect-[810/336]'
      )}
    >
      <svg
        className="block size-full overflow-visible"
        viewBox={`0 0 ${full ? width : windowWidth} 336`}
      >
        <Landscape offset={full ? undefined : offset} seed={seed} />
        <g
          className="motion-safe:transition-transform motion-safe:duration-500"
          style={{ transform: `translateX(${-offset}px)` }}
        >
          <g fill="none" strokeLinecap="round" strokeLinejoin="round">
            <polyline
              points={route}
              stroke="#713834"
              strokeOpacity=".3"
              strokeWidth="25"
            />
            <polyline points={route} stroke="#eab77b" strokeWidth="21" />
            <polyline points={route} stroke="#ffe6ac" strokeWidth="14" />
            {progress > 0 && (
              <polyline
                pathLength="1"
                points={route}
                stroke="#e87732"
                strokeDasharray="1"
                strokeDashoffset={1 - progress}
                strokeWidth="8"
              />
            )}
          </g>
          {Array.from({ length: 11 }, (_, i) => {
            const at = start + ((finish - start) * i) / 10;
            return (
              <circle
                cx={at}
                cy={road(at)}
                fill={i / 10 <= progress ? '#d76a31' : '#996142'}
                key={at}
                r={i === 0 ? 13 : 8}
                stroke="#fffbdf"
                strokeWidth="4"
              />
            );
          })}
          <g transform={`translate(${finish} ${road(finish)})`}>
            <path d="M0 0V-111" stroke="#44273b" strokeWidth="6" />
            <path
              d="M2-107Q18-118 38-109T80-107L65-89 78-70Q59-60 36-71T2-69Z"
              fill="#ec483e"
            />
            <path d="M2-107Q16-116 38-109L37-71Q17-81 2-69Z" fill="#ff784c" />
            {progress === 1 && (
              <path
                d="M12-91L21-83 35-100"
                fill="none"
                stroke="#fff8de"
                strokeLinecap="round"
                strokeWidth="6"
              />
            )}
            <circle cy="-111" fill="#ffdc78" r="6" />
          </g>
          <g transform={`translate(${x} ${road(x)})`}>
            <circle fill="#572935" opacity=".24" r="26" />
            <circle fill="#f4602d" r="16" stroke="#fffbea" strokeWidth="8" />
            <circle cx="-2" cy="-2" fill="#ffd085" r="5" />
          </g>
        </g>
      </svg>
    </div>
  );
}

// All positions come from the topic ID. Renaming, sorting and revisiting
// a topic leave its landmarks in place.
const Landscape = memo(function Landscape({
  seed,
  offset,
}: {
  seed: number;
  offset?: number;
}) {
  const id = useId();
  const scene = landscapes[seed % landscapes.length];
  const { sky, horizon, peak, shadow, snow, far, trees, near, water, grass } =
    scene;
  const desert = scene.name === 'canyon',
    night = scene.name === 'moon',
    valley = scene.name === 'valley';
  const sun = night ? '#fff3d6' : '#fff0b9';
  const random = (n: number) =>
    (Math.imul((seed + 1) ^ Math.imul(997, n + 1), 2_654_435_761) >>> 0) /
    4_294_967_296;
  const tree = desert ? 'cactus' : valley ? 'poplar' : 'pine';
  // Centre the distant layers in the crop. The path itself moves 1:1.
  const layer = (speed: number) => ({
    className: 'motion-safe:transition-transform motion-safe:duration-500',
    style: {
      transform: `translateX(${offset === undefined ? 0 : -(offset * speed + (windowWidth * (1 - speed)) / 2)}px)`,
    },
  });
  const stamp = (
    name: string,
    x: number,
    y: number,
    z: number,
    fill: string = near
  ) => (
    <use
      fill={fill}
      href={`#${id}${name}`}
      transform={`translate(${x} ${y}) scale(${z})`}
    />
  );
  return (
    <>
      <defs>
        <linearGradient id={id + 'sky'} x2="0" y2="1">
          <stop stopColor={sky} />
          <stop offset="1" stopColor={horizon} />
        </linearGradient>
        <linearGradient id={id + 'hill'} x2="0" y2="1">
          <stop stopColor={scene.hill} />
          <stop offset=".67" stopColor={grass} />
        </linearGradient>
        <path
          d="M0 0Q4-5 21-5Q21-12 36-12C40-34 70-36 81-16Q100-22 105-9Q116-10 121-5Q145-5 150-1Z"
          id={id + 'cloud'}
        />
        <g id={id + 'pine'}>
          <path d="M-1 0V-7L-15-5-8-14-13-12-6-23-10-21-4-32-7-30 0-50 6-32 4-33 10-22 6-24 13-13 8-15 16-5 2-7V0Z" />
          <path
            d="M0-49L-7-30-4-32-10-21-6-23-13-12-8-14-15-5 0-9Z"
            fill={sun}
            opacity=".15"
          />
        </g>
        <path d="M-1 0V-6C-15-7-5-52 0-51S14-7 1-6V0Z" id={id + 'poplar'} />
        <path
          d="M-3 0V-17Q-14-16-14-26V-34Q-11-38-9-34V-26Q-9-22-3-22V-47Q0-53 3-47V-29Q10-28 10-34V-40Q12-44 15-40V-32Q15-23 3-24V0Z"
          id={id + 'cactus'}
        />
        <path
          d="M-22 0Q-24-9-15-8Q-12-19-4-13Q3-25 11-12Q24-15 21-2Z"
          id={id + 'bush'}
        />
        <path d="M0 0L-9-8-3-6-6-14 0-6 2-17 3-5 11-11 5-2Z" id={id + 'tuft'} />
        <g id={id + 'peak'}>
          <path
            d="M-248 0L-140-70-115-66-38-120 0-149 44-115 58-121 112-92 128-71 170-59 260 0Z"
            fill={peak}
          />
          <path
            d="M0-149L-6-108 44-58 25-65 75 0H260L170-59 128-71 112-92 58-121 44-115Z"
            fill={shadow}
          />
          <path
            d="M-115-66L0-149 44-115 58-121 112-92 128-71 63-103 71-81 25-108 24-93-6-125-47-82-42-103Z"
            fill={snow}
          />
        </g>
        <g id={id + 'mesa'}>
          <path
            d="M-125 0L-64-39-50-112-35-134H36L47-122 59-41 130 0Z"
            fill={peak}
          />
          <path
            d="M-125 0L-64-39-50-112-35-134-30-48 41-39-5-29 70 0Z"
            fill={shadow}
          />
          <path d="M-35-134H36L44-126H-32Z" fill={snow} />
        </g>
        <g id={id + 'house'}>
          <path d="M-29 0V-24L-11-36H19L35-24V0Z" fill="#fff0ca" />
          <path d="M-29 0V-24L-13-40 3-24V0Z" fill="#ca7246" />
          <path d="M-21-39V-50H-16V-38ZM-37-21L-14-44H21L41-21H0L-14-36-29-21ZM-18 0V-17H-9V0ZM6-16h6v9H6Zm10 0h6v9h-6Zm10 0h6v9h-6Z" />
          <path d="M-14-44L0-21H41L21-44Z" fill="#ad4935" />
          <path
            d="M-19-55q-4-5 0-10t0-12"
            fill="none"
            opacity=".72"
            stroke={snow}
            strokeWidth="3"
          />
        </g>
        {valley && (
          <g id={id + 'mill'}>
            <path d="M-16 0L-9-51H9L17 0Z" fill="#fff0cc" />
            <path d="M-16-47L0-68 16-47Z" fill="#bb4b36" />
            <path d="M-4 0V-15H4V0M-4-29V-37H3V-29" />
            {[32, 122, 212, 302].map((a) => (
              <path
                d="M0 0V-41H9V-9L0-6M0-31H9M0-20H9"
                fill="#fffbe1"
                key={a}
                stroke={near}
                strokeWidth="1.3"
                transform={`translate(0 -48) rotate(${a})`}
              />
            ))}
          </g>
        )}
        {night && (
          <g id={id + 'tower'}>
            <path d="M0 0V-116" stroke={near} strokeWidth="4" />
            {[0, 1, 2, 3].map((i) => (
              <g
                key={i}
                transform={`translate(0 ${-i * 21}) scale(${1 - i * 0.14} 1)`}
              >
                <path d="M-31 0V-21H31V0Z" fill="#ae5460" />
                <path
                  d="M-18-6v-9m18 9v-9m18 9v-9"
                  stroke="#ffbc6c"
                  strokeWidth="6"
                />
                <path d="M-42-23Q-10-21 0-40Q10-21 42-23L35-17H-35Z" />
              </g>
            ))}
          </g>
        )}
      </defs>
      <rect fill={sky} height="100" width={width} y="-90" />
      <rect fill={`url(#${id}sky)`} height="207" width={width} />
      <g {...layer(0.15)}>
        <g transform={`translate(${680 + random(10) * 160} 64)`}>
          <circle fill={sun} opacity=".17" r="76" />
          <circle fill={sun} opacity=".24" r="52" />
          <circle fill={sun} r="37" />
        </g>
        {night &&
          Array.from({ length: 92 }, (_, i) => (
            <circle
              cx={random(i) * width}
              cy={random(i + 600) * 150 - 35}
              fill={sun}
              key={i}
              r={1 + random(i + 333)}
            />
          ))}
        <g opacity={night ? 0.25 : 0.88}>
          {Array.from({ length: 10 }, (_, i) => (
            <g key={i}>
              {stamp(
                'cloud',
                i * 174 - 44,
                12 + random(i) * 70,
                0.65 + random(i + 43) * 0.65,
                snow
              )}
            </g>
          ))}
        </g>
        {[213, 574, 940, 1350].map((x) => (
          <path
            d="M0 0q8 0 11 6 3-7 11-8m9 11q5 0 7 4 3-5 8-6"
            fill="none"
            key={x}
            stroke={night ? snow : trees}
            strokeWidth="2"
            transform={`translate(${x} ${26 + random(x) * 15})`}
          />
        ))}
      </g>
      <g {...layer(0.32)}>
        <path d={mountains} fill={peak} />
        {valley ? (
          <path
            d="M0 110Q200 65 400 120T790 99T1230 105T1620 90V230H0Z"
            fill={shadow}
          />
        ) : (
          [50, 272, 497, 907, 1090, 1330, 1540].map((x, i) => (
            <g key={x}>
              {stamp(
                desert ? 'mesa' : 'peak',
                x,
                186,
                [0.86, 1.07, 0.72, 0.64, 1.06, 0.65, 0.84][i]
              )}
            </g>
          ))
        )}
        <path
          d="M0 140Q112 103 257 158T522 142T766 154T1120 131T1344 149T1620 129V247H0Z"
          fill={far}
        />
        <path d="M0 163H1620V300H0Z" fill={valley || desert ? far : water} />
        {!(desert || valley) && (
          <g opacity=".68" stroke={sun} strokeWidth="2">
            {Array.from({ length: 55 }, (_, i) => (
              <path
                d={`M${random(i) * width} ${166 + random(i + 11) * 42}h${5 + random(i + 77) * 41}`}
                key={i}
              />
            ))}
          </g>
        )}
      </g>
      <g {...layer(0.69)}>
        <path d={bank} fill={trees} />
        {Array.from({ length: 86 }, (_, i) => {
          const x = i * 19;
          return (
            Math.sin(x / 55) < 0.5 && (
              <g key={x}>
                {stamp(
                  desert ? 'bush' : tree,
                  x,
                  ridge(x) + 4,
                  0.32 + random(i + 85) * 0.61,
                  trees
                )}
              </g>
            )
          );
        })}
        {[190, 651, 1160, 1465].map((x, i) => (
          <g key={x}>
            {stamp(
              valley ? 'mill' : night ? 'tower' : 'house',
              x,
              ridge(x) + 3,
              i % 2 ? 0.98 : 0.79
            )}
            {!(night || valley) &&
              stamp('house', x + 54, ridge(x + 54) + 3, 0.67)}
          </g>
        ))}
        {scene.name === 'alpine' && (
          <>
            <path
              d="M0 22Q170 68 342 57Q825 129 1300 57Q1470 66 1620 32M342 57V205M1300 57V212"
              fill="none"
              stroke={near}
              strokeWidth="2.6"
            />
            <g transform="translate(910 91)">
              <path d="M0 0V15" stroke={near} strokeWidth="4" />
              <path d="M-15 15Q0 9 15 15L18 35Q0 40-18 35Z" fill="#e35335" />
              <path d="M-13 17H-2V27H-14ZM1 17H12L14 27H1Z" fill={near} />
            </g>
          </>
        )}
      </g>
      <g {...layer(1)}>
        <path d={meadow} fill={`url(#${id}hill)`} />
        {Array.from({ length: 76 }, (_, i) => {
          const x = i * 22;
          return (
            Math.sin(x / 60) > 0.28 &&
            Math.abs(x - finish) > 82 && (
              <g key={x}>
                {stamp(
                  tree,
                  x,
                  hill(x) + 5,
                  0.46 + random(i) * 1.09,
                  i % 2 ? near : trees
                )}
              </g>
            )
          );
        })}
        <g transform={`translate(343 ${hill(343) + 2})`}>
          <path d="M0 0V-55" stroke="#6a3c31" strokeWidth="7" />
          <path d="M-15-51H27L39-41 27-31H-15Z" fill="#b5623b" />
          <path
            d="M-5-41H23M17-47L23-41 17-35"
            fill="none"
            stroke={sun}
            strokeWidth="3"
          />
        </g>
        <g transform={`translate(1065 ${hill(1065) + 3})`}>
          <path d="M-41 0L-14-45 22-43 44 0Z" fill="#f09544" />
          <path d="M-41 0L-14-45 11 0Z" fill="#ffdb83" />
          <path d="M-29 0L-14-34-2 0Z" fill={near} />
        </g>
        <path d={bushes} fill={near} />
        {Array.from({ length: 83 }, (_, i) => {
          const x = i * 20;
          return (
            <g key={x}>
              {stamp(
                i % 3 ? 'tuft' : 'bush',
                x,
                edge(x) + 5,
                0.46 + random(i) * 0.76
              )}
              <circle
                cx={x}
                cy={edge(x) - random(i + 4) * 8}
                fill={sun}
                r={2 + random(i) * 2}
              />
              <circle
                cx={x + 12}
                cy={road(x) - 17}
                fill={snow}
                r={random(i + 20) * 2.5}
              />
            </g>
          );
        })}
      </g>
    </>
  );
});
