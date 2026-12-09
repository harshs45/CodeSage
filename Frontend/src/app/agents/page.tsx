"use client";

import { useState } from "react";
import { Bot, CheckCircle2, SkipForward, XCircle } from "lucide-react";
import { agents } from "@/lib/mock-data";

export default function AgentsPage() {
  const [selected,setSelected]=useState(agents[0]);
  const pipeline=["Job queued","Worker picks up job","Six agents execute","Main reviewer consolidates","Check Run published"];
  return <main>
    <div className="mb-5"><h2 className="text-xl font-semibold">AI Agents</h2><p className="mt-1 text-xs text-[#858b99]">Six specialist review agents and pipeline status</p></div>
    <section className="mb-5 grid gap-2 rounded-lg border border-[#282e3a] bg-[#151923] p-4 sm:grid-cols-5">{pipeline.map((step,index)=><div key={step} className="relative flex items-center gap-2"><div className="grid size-7 shrink-0 place-items-center rounded-full border border-[#8177d8] bg-[#20223a] text-[10px] text-[#b4acf5]">{index+1}</div><span className="text-[10px] leading-4">{step}</span>{index<4&&<div className="absolute left-7 top-9 hidden h-px w-[calc(100%-40px)] bg-[#343b49] sm:block"/>}</div>)}</section>
    <section className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">{agents.map(agent=>{const Icon=agent.status==="succeeded"?CheckCircle2:agent.status==="failed"?XCircle:SkipForward; return <button key={agent.id} onClick={()=>setSelected(agent)} className={`rounded-lg border p-4 text-left transition ${selected.id===agent.id?"border-[#8177d8] bg-[#1b1d2a]":"border-[#282e3a] bg-[#151923] hover:border-[#3d4453]"}`}><div className="flex items-start justify-between"><div className="grid size-9 place-items-center rounded-md bg-[#20253a] text-[#8177d8]"><Bot size={18}/></div><Icon size={15} className={agent.status==="succeeded"?"text-[#79c99a]":agent.status==="failed"?"text-[#df8b95]":"text-[#ddb96b]"}/></div><h3 className="mt-4 text-sm font-semibold">{agent.name}</h3><p className="mt-1 min-h-8 text-[10px] leading-4 text-[#858b99]">{agent.description}</p><div className="mt-4 grid grid-cols-3 border-t border-[#282e3a] pt-3 text-center"><div><div className="text-sm font-semibold">{agent.findings}</div><div className="text-[9px] text-[#858b99]">Findings</div></div><div><div className="text-sm font-semibold">{agent.duration}</div><div className="text-[9px] text-[#858b99]">Duration</div></div><div><div className="text-sm font-semibold">{agent.tokens.toLocaleString()}</div><div className="text-[9px] text-[#858b99]">Tokens</div></div></div>{agent.reason&&<div className="mt-3 rounded-md bg-[#292316] px-2 py-1 text-[9px] text-[#ddb96b]">{agent.reason}</div>}</button>})}</section>
    <aside className="mt-4 rounded-lg border border-[#282e3a] bg-[#151923] p-4"><h3 className="text-sm font-semibold">{selected.name} execution details</h3><div className="mt-3 grid gap-3 sm:grid-cols-4">{[["Status",selected.status],["Findings",String(selected.findings)],["Retries",String(selected.retries)],["Token usage",selected.tokens.toLocaleString()]].map(([label,value])=><div key={label} className="rounded-md bg-[#10131a] p-3"><div className="text-[9px] text-[#858b99]">{label}</div><div className="mt-1 text-xs capitalize">{value}</div></div>)}</div></aside>
  </main>;
}
