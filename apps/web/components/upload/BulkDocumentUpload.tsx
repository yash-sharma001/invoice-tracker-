"use client";

import { useRef, useState } from "react";
import { Panel } from "@/components/ui/Panel";
import { Button } from "@/components/ui/Button";
import { Callout } from "@/components/ui/Callout";
import { Badge } from "@/components/ui/Badge";
import { IconUpload } from "@/components/ui/icons";
import { cn } from "@/lib/cn";

type JobStatus = "queued" | "processing" | "done" | "failed";

interface Job {
  job_id: string;
  filename: string;
  status: JobStatus;
  result?: {
    valid: boolean;
    issues: string[];
    review_queue_id: string | null;
  } | null;
}

const STATUS_TONE: Record<JobStatus, "neutral" | "warn" | "ok" | "bad"> = {
  queued: "neutral",
  processing: "warn",
  done: "ok",
  failed: "bad",
};

const MAX_FILES = 50;

/** Multiple PDFs/images at once. Each file is uploaded and processed in its
 * own request, one after another (no background queue — every request
 * finishes well inside the serverless time limit), and lands in the Review
 * Queue (extracted + validated, whether or not it's clean) since nobody's
 * watching this tab to click "create" the way the single-document flow works. */
export function BulkDocumentUpload() {
  const inputRef = useRef<HTMLInputElement>(null);
  const [jobs, setJobs] = useState<Job[]>([]);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  function pickFiles() {
    inputRef.current?.click();
  }

  const update = (id: string, patch: Partial<Job>) =>
    setJobs((prev) => prev.map((j) => (j.job_id === id ? { ...j, ...patch } : j)));

  async function processOne(job: Job, file: File) {
    update(job.job_id, { status: "processing" });
    try {
      const fd = new FormData();
      fd.append("files", file);
      const resp = await fetch("/api/bulk-upload", { method: "POST", body: fd });
      const body = await resp.json().catch(() => null);
      if (!resp.ok || !body?.jobs?.[0]) {
        const msg = body?.error ?? `Upload failed (${resp.status}).`;
        update(job.job_id, { status: "failed", result: { valid: false, issues: [msg], review_queue_id: null } });
        return;
      }
      const done: Job = body.jobs[0];
      update(job.job_id, { status: done.status, result: done.result });
    } catch {
      update(job.job_id, {
        status: "failed",
        result: { valid: false, issues: ["Could not reach the server."], review_queue_id: null },
      });
    }
  }

  async function onFilesChosen(files: FileList | null) {
    if (!files || files.length === 0) return;
    const list = Array.from(files);
    if (inputRef.current) inputRef.current.value = "";
    if (list.length > MAX_FILES) {
      setErr(`Too many files — max ${MAX_FILES} per batch.`);
      return;
    }
    const tooBig = list.find((f) => f.size > 20 * 1024 * 1024);
    if (tooBig) {
      setErr(`"${tooBig.name}" is larger than 20 MB.`);
      return;
    }
    setErr(null);
    setBusy(true);
    const batch = list.map((f, i) => ({
      file: f,
      job: { job_id: `${Date.now()}-${i}`, filename: f.name, status: "queued" as JobStatus, result: null },
    }));
    setJobs((prev) => [...batch.map((b) => b.job), ...prev]);
    try {
      for (const { job, file } of batch) await processOne(job, file);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-4">
      <Panel>
        <div
          className="flex cursor-pointer flex-col items-center justify-center gap-2 rounded-lg border-2 border-dashed border-line px-6 py-10 text-center hover:border-accent"
          onClick={pickFiles}
        >
          <IconUpload className="h-6 w-6 text-ink-muted" />
          <div className="text-sm text-ink">Click to choose multiple PDFs / images</div>
          <div className="text-2xs text-ink-muted">
            Each is read in turn (keep this tab open), then lands in the Review Queue.
          </div>
          <input
            ref={inputRef}
            type="file"
            multiple
            accept=".pdf,.png,.jpg,.jpeg,.webp,.tif,.tiff,application/pdf,image/*"
            className="hidden"
            onChange={(e) => onFilesChosen(e.target.files)}
          />
          <Button type="button" disabled={busy} onClick={(e) => { e.stopPropagation(); pickFiles(); }}>
            {busy ? "Processing…" : "Choose files"}
          </Button>
        </div>
        {err && <Callout tone="bad" className="mt-3 text-xs">{err}</Callout>}
      </Panel>

      {jobs.length > 0 && (
        <Panel title={`Batch (${jobs.length})`}>
          <ul className="divide-y divide-line">
            {jobs.map((j) => (
              <li key={j.job_id} className="flex items-center justify-between gap-3 py-2 text-sm">
                <span className="truncate">{j.filename}</span>
                <div className="flex shrink-0 items-center gap-2">
                  {j.result && !j.result.valid && j.result.issues?.length > 0 && (
                    <span className="text-2xs text-ink-muted">{j.result.issues[0]}</span>
                  )}
                  {j.result?.review_queue_id && (
                    <span className="tabular text-2xs text-ink-muted">
                      queue #{j.result.review_queue_id.slice(0, 8)}
                    </span>
                  )}
                  <Badge tone={STATUS_TONE[j.status]}>{j.status}</Badge>
                </div>
              </li>
            ))}
          </ul>
        </Panel>
      )}
    </div>
  );
}
