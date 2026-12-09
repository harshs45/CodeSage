import { Activity, Database, Cpu, MonitorCog, Gauge } from "lucide-react";

export default function MonitoringPage() {
  const sections=[
    {title:"Render API",icon:ServerIcon,status:"Healthy",rows:[["Health","Healthy"],["Readiness","Ready"],["Last checked","30 seconds ago"]]},
    {title:"Redis",icon:Database,status:"Connected",rows:[["Waiting jobs","18"],["Active jobs","3"],["Queue status","Connected"]]},
    {title:"Windows Worker",icon:MonitorCog,status:"Demo online",rows:[["Last heartbeat","12 seconds ago"],["Last seen","12 seconds ago"],["Process","Running"]]},
    {title:"Groq",icon:Cpu,status:"Available",rows:[["Rate limit","Normal"],["Cooldown","None"],["Token usage","54.8k"]]},
  ];
  return <main><div className="mb-5"><h2 className="text-xl font-semibold">System Monitoring</h2><p className="mt-1 text-xs text-[#858b99]">Demonstration observability status</p></div><section className="grid gap-3 md:grid-cols-2">{sections.map((section)=>{const Icon=section.icon;return <article key={section.title} className="rounded-lg border border-[#282e3a] bg-[#151923] p-4"><div className="flex items-center gap-3"><Icon size={17} className="text-[#8177d8]"/><h3 className="text-sm font-semibold">{section.title}</h3><span className="ml-auto text-[10px] text-[#79c99a]">{section.status}</span></div><div className="mt-4 divide-y divide-[#282e3a]">{section.rows.map(([label,value])=><div key={label} className="flex justify-between py-2 text-[11px]"><span className="text-[#858b99]">{label}</span><span>{value}</span></div>)}</div></article>})}</section><section className="mt-3 grid gap-3 sm:grid-cols-2 xl:grid-cols-4">{[["Model concurrency","3 / 6"],["Token budget","54.8k / 120k"],["Queue backlog","18 waiting"],["Active reservations","3"]].map(([label,value])=><article key={label} className="rounded-lg border border-[#282e3a] bg-[#151923] p-4"><Gauge size={15} className="text-[#8177d8]"/><div className="mt-3 text-[10px] text-[#858b99]">{label}</div><div className="mt-1 text-sm font-semibold">{value}</div></article>)}</section><div className="mt-4 flex items-center gap-2 text-[10px] text-[#858b99]"><Activity size={12}/> All monitoring values are fixed mock data.</div></main>;
}
function ServerIcon({size,className}:{size:number;className?:string}){return <Activity size={size} className={className}/>}
