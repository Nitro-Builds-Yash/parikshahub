import { useEffect, useState } from "react";
import { call } from "./api";

// What a gate officer sees after scanning the QR code on an admit card.
export function Verify({ token }: { token: string }) {
  const [r, setR] = useState<any>(null);
  useEffect(() => { call(`/results/cards/verify/${encodeURIComponent(token)}`).then((x) => setR(x.body)); }, [token]);
  if (!r) return <div className="verify-scene"><p>Checking the admit card…</p></div>;
  return (
    <div className="verify-scene"><div>
      <h1>Admit card check</h1>
      <div className={`stamp ${r.valid ? "ok" : "bad"}`} role="status">{r.valid ? "VALID" : "NOT VALID"}</div>
      {r.candidateId ? (
        <dl className="facts" style={{ justifyContent: "center", textAlign: "left", maxWidth: 420, margin: "0 auto" }}>
          <dt>Application</dt><dd>{r.candidateId}</dd>
          <dt>Name</dt><dd>{r.name}</dd>
          <dt>Centre</dt><dd>{r.centreId}</dd>
          <dt>Shift and seat</dt><dd>Shift {r.shift}, seat {r.seatNo}</dd>
          <dt>Card version</dt><dd>{r.version}</dd>
        </dl>
      ) : null}
      {!r.valid && <p style={{ margin: "24px auto" }}>{r.reason ? `This card was ${r.reason}. Ask the candidate for the current card.` : "This code was not issued by the board."}</p>}
      <p className="note" style={{ margin: "24px auto" }}>Only the details a gate officer needs are shown. Photo and date of birth stay private.</p>
    </div></div>
  );
}

// What anyone sees after scanning the QR code on a selection.
export function VerifySelection({ token }: { token: string }) {
  const [r, setR] = useState<any>(null);
  useEffect(() => { call(`/results/selection/verify/${encodeURIComponent(token)}`).then((x) => setR(x.body)); }, [token]);
  if (!r) return <div className="verify-scene"><p>Checking the selection…</p></div>;
  return (
    <div className="verify-scene"><div>
      <h1>Selection check</h1>
      <div className={`stamp ${r.valid ? "ok" : "bad"}`} role="status">{r.valid ? "VALID" : "NOT VALID"}</div>
      {r.candidateId ? (
        <dl className="facts" style={{ justifyContent: "center", textAlign: "left", maxWidth: 420, margin: "0 auto" }}>
          <dt>Application</dt><dd>{r.candidateId}</dd>
          <dt>Department</dt><dd>{r.department}</dd>
          <dt>Issued in</dt><dd>Revision {r.issuedInRevision}</dd>
          <dt>Checked against</dt><dd>Revision {r.checkedAgainstRevision} (latest published)</dd>
        </dl>
      ) : null}
      {!r.valid && <p style={{ margin: "24px auto" }}>{r.candidateId ? `This selection was ${r.reason}.` : "This code was not issued by the board."}</p>}
    </div></div>
  );
}
