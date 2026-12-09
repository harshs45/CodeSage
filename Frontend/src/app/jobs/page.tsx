"use client";

import { useMemo, useState } from "react";
import { Search, X } from "lucide-react";
import { jobs, ReviewJob } from "@/lib/mock-data";
import { StatusBadge } from "@/components/status";

export default function JobsPage() {
  const [tab,setTab] = useState("all");
  const [query,setQuery] = useState("");
  const [selected,setSelected] = useState<ReviewJob|null>(null);
  const filtered = useMemo(() => jobs.filter((job) => (tab==="all"||job.status===tab)&&(!query||`${job.id} ${job.repository} ${job.number}`.toLowerCase().includes(query.toLowerCase()))),[tab,query]);
  const counts = {waiting:1,active:1,completed:2,failed:1};
  return <main>
    <div className="mb-5"><h2 className="text-xl font-semibold">Job Queue</h2><p className="mt-1 text-xs text-[#858b99]">BullMQ-inspired review job monitoring</p></div>
    <section className="mb-5 grid gap-3 grid-cols-2 xl:grid-cols-4">{Object.entries(counts).map(([label,value]) => <article key={label} className="rounded-lg border border-[#282e3a] bg-[#151923] p-4"><div className="text-xs text-[#858b99] capitalize">{label}</div><div className="mt-2 text-2xl font-semibold">{value}</div></article>)}</section>
    <div className="mb-3 flex flex-col gap-2 sm:flex-row sm:items-center"><div className="flex rounded-md border border-[#282e3a] bg-[#151923] p-1">{["all","waiting","active","completed","failed"].map((item)=><button key={item} onClick={()=>setTab(item)} className={`rounded px-3 py-1.5 text-[10px] capitalize ${tab===item?"bg-[#272d3d] text-white":"text-[#858b99]"}`}>{item}</button>)}</div><label className="flex h-9 flex-1 items-center gap-2 rounded-md border border-[#282e3a] bg-[#151923] px-3 text-xs sm:max-w-[280px] sm:ml-auto"><Search size={14}/><input value={query} onChange={(e)=>setQuery(e.target.value)} placeholder="Search jobs" className="w-full bg-transparent outline-none"/></label></div>
    <div className="overflow-x-auto rounded-lg border border-[#282e3a] bg-[#151923]"><table className="w-full min-w-[900px] text-left text-xs"><thead className="border-b border-[#282e3a] text-[10px] uppercase text-[#858b99]"><tr>{["Job ID","Repository","PR","Head SHA","Status","Attempts","Created","Duration"].map(h=><th key={h} className="px-4 py-3 font-medium">{h}</th>)}</tr></thead><tbody className="divide-y divide-[#282e3a]">{filtered.map(job=><tr key={job.id} onClick={()=>setSelected(job)} className="cursor-pointer hover:bg-[#191d27]"><td className="px-4 py-3 font-mono">{job.id}</td><td className="px-4 py-3">{job.repository}</td><td className="px-4 py-3">#{job.number}</td><td className="px-4 py-3 font-mono text-[#858b99]">{job.sha}</td><td className="px-4 py-3"><StatusBadge status={job.status}/></td><td className="px-4 py-3">{job.attempts}</td><td className="px-4 py-3 text-[#858b99]">{job.created}</td><td className="px-4 py-3">{job.duration}</td></tr>)}</tbody></table></div>
    {selected&&<><button className="fixed inset-0 z-40 bg-black/60" aria-label="Close job details" onClick={()=>setSelected(null)}/><aside className="fixed right-0 top-0 z-50 h-full w-full max-w-md overflow-y-auto border-l border-[#282e3a] bg-[#151923] p-5"><div className="flex items-center justify-between"><h3 className="text-sm font-semibold">Job details</h3><button onClick={()=>setSelected(null)} aria-label="Close"><X size={17}/></button></div><div className="mt-5 space-y-3 text-xs">{[
      ["Job ID",selected.id],["Repository",selected.repository],["PR",`#${selected.number}`],["Head SHA",selected.sha],["Delivery ID",selected.deliveryId],["Correlation ID",selected.correlationId],["Current state",selected.status],["Attempts",String(selected.attempts)],["Created",selected.created],["Duration",selected.duration],
    ].map(([label,value])=><div key={label} className="flex justify-between gap-4 border-b border-[#282e3a] py-2"><span className="text-[#858b99]">{label}</span><span className="text-right font-mono">{value}</span></div>)}</div><div className="mt-5 rounded-md border border-[#282e3a] p-3"><div className="text-xs font-medium">Publication status</div><div className="mt-2"><StatusBadge status={selected.publication}/></div><p className="mt-2 text-[10px] leading-5 text-[#858b99]">Job completion and GitHub Check Run publication are tracked independently.</p></div>{selected.reason&&<div className="mt-3 rounded-md border border-[#57343a] bg-[#28191d] p-3 text-[10px] text-[#df8b95]">{selected.reason}</div>}</aside></>}
  </main>;
}
