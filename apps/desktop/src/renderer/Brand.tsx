import { useEffect, useRef } from 'react';

export function Mark({ mini = false }: { mini?: boolean }): React.JSX.Element {
  return <span className={mini ? 'll-mark mini' : 'll-mark'} aria-hidden="true"><b /><b /><b /></span>;
}

/** Paint the ribbons once per palette; transitions only composite the canvas. */
export function Silk({ dark }: { dark: boolean }): React.JSX.Element {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const canvas = ref.current;
    const ctx = canvas?.getContext('2d');
    if (!canvas || !ctx) return;
    const frame = requestAnimationFrame(() => {
      canvas.width = 1500;
      canvas.height = 990;
      ctx.scale(1.5, 1.5);
      draw(ctx, dark);
    });
    return () => cancelAnimationFrame(frame);
  }, [dark]);
  return <canvas ref={ref} className="ll-silk" aria-hidden="true" />;
}

function draw(ctx: CanvasRenderingContext2D, dark: boolean): void {
 const color=(s: string, a: number)=>"rgba("+s+","+a+")";
 const hues=dark?["38,107,225","109,205,255","104,99,230","59,158,255","209,246,255"]:["52,119,243","111,221,255","133,113,246","44,154,247","255,255,255"];
 const glow=(x: number, y: number, r: number, i: number, a: number)=>{
  const g=ctx.createRadialGradient(x,y,0,x,y,r);
  g.addColorStop(0,color(hues[i],a));g.addColorStop(1,color(hues[i],0));ctx.fillStyle=g;ctx.fillRect(0,0,1000,660);
 };
 glow(20,485,430,3,dark ? .28 : .22);glow(885,559,445,2,dark ? .38 : .27);glow(518,655,375,1,.23);
 function path(p: number[]){
   ctx.beginPath();ctx.moveTo(-35,p[0]);ctx.bezierCurveTo(p[1],p[2],p[3],p[4],p[5],p[6]);ctx.bezierCurveTo(p[7],p[8],p[9],p[10],1035,p[11]);
 }
 function sheet(a: number[], b: number[], i: number, k: number, s: number){
  const N=300;
  for(let j=0;j<=N;j++){
    const t=j/N,p=a.map((v,l)=>v+(b[l]-v)*t);
    const k1=s*(.042+.055*Math.sin(Math.PI*t)+.26*Math.exp(-t*27)+.13*Math.exp(-(1-t)*20));
    const g=ctx.createLinearGradient(0,0,1000,0);
    [[0,i,1],[.18,k,.79],[.47,1,.21],[.74,i,.68],[1,k,1]].forEach(([x,ind,intensity])=>g.addColorStop(x,color(hues[ind],k1*intensity)));
    ctx.strokeStyle=g;ctx.lineWidth=2;path(p);ctx.stroke();
    if(j%8===0||j===1||j===3){
      ctx.strokeStyle=color(hues[4],(j === 1 ? .88 : j === 3 ? .38 : .14)*(dark ? .49 : 1));ctx.lineWidth=j===1?1.55:.65;ctx.stroke();
    }
  }
 }
 sheet([201,160,240,180,510,472,537,690,557,820,305,166],[409,198,571,250,640,500,600,725,563,882,325,308],2,0,.43);
 sheet([414,220,295,290,480,533,469,810,457,872,253,287],[590,199,518,309,566,512,559,749,544,906,410,424],0,3,.64);
 sheet([260,185,422,252,637,532,578,786,524,835,392,355],[520,142,597,428,667,651,534,813,437,934,374,473],3,1,.9);
 sheet([458,221,386,327,685,604,551,746,484,895,371,458],[624,193,437,400,732,709,575,883,487,935,403,564],0,2,.65);
 sheet([475,135,423,344,700,617,575,829,478,965,534,592],[703,85,457,409,681,650,632,858,588,974,618,695],1,0,.5);
 glow(524,400,385,4,dark ? .04 : .34);glow(17,299,205,1,.21);glow(991,518,175,4,dark ? .06 : .23);
}
