#!/usr/bin/env python3
"""Matt Realty Desk: a small, local-only real-estate relationship manager."""

from __future__ import annotations

import csv
import io
import hashlib
import json
import os
import re
import shutil
import sqlite3
import subprocess
import tempfile
import threading
import time
import urllib.error
import urllib.request
import uuid
from contextlib import closing
from datetime import datetime, timedelta, timezone
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse

APP_DIR = Path(__file__).resolve().parent
STATIC_DIR = APP_DIR / "static"
DATA_DIR = Path(os.environ.get("MATT_REALTY_DATA", Path.home() / ".local/share/matt-realty-desk"))
DB_PATH = DATA_DIR / "realty.db"
BACKUP_DIR = DATA_DIR / "backups"
HOST = os.environ.get("MATT_REALTY_HOST", "127.0.0.1")
PORT = int(os.environ.get("MATT_REALTY_PORT", "3010"))
VOICE_BINARY = os.environ.get("MATT_REALTY_VOICE_BINARY", "/usr/lib/voxtype/voxtype-onnx-avx2")
VOICE_CONFIG = Path(os.environ.get("MATT_REALTY_VOICE_CONFIG", APP_DIR / "voice.toml"))
VOICE_ENGINE = os.environ.get("MATT_REALTY_VOICE_ENGINE", "parakeet")
VOICE_MODEL = os.environ.get("MATT_REALTY_VOICE_MODEL", "parakeet-tdt-0.6b-v3-int8")
ASSISTANT_MODEL = os.environ.get("MATT_REALTY_ASSISTANT_MODEL", "qwen3:0.6b")
DISCUSSION_MODEL = os.environ.get("MATT_REALTY_DISCUSSION_MODEL", "qwen3:1.7b")
PENDING_ACTIONS: dict[str, dict] = {}
PENDING_LOCK = threading.Lock()
ANSI_ESCAPE = re.compile(r"\x1b\[[0-?]*[ -/]*[@-~]")


class GroupDraftError(ValueError):
    def __init__(self,message,status=400):
        super().__init__(message); self.status=status

GROUP_COLUMNS="id,first_name,last_name,email,email_permission,archived,type,stage,updated_at"
GROUP_PATTERN=re.compile(r"^Group:([a-f0-9-]{36});([a-f0-9]{64});n=(\d+);contact=(\d+);Subscribed$",re.I)
def group_metadata(value):
    if not isinstance(value,str): return None
    match=GROUP_PATTERN.fullmatch(value or "")
    return {"batch":match[1],"fingerprint":match[2],"count":int(match[3]),"contact_id":int(match[4])} if match else None

def compact_json(value):
    return json.dumps(value,ensure_ascii=False,separators=(",",":"))

def campaign_audience(conn):
    contacts=[dict(row) for row in conn.execute(f"SELECT {GROUP_COLUMNS} FROM contacts ORDER BY id")]
    suppressed={c["email"].strip().lower() for c in contacts if c["email_permission"].strip().lower()=="unsubscribed" and c["email"].strip()}
    for c in contacts:
        email=c["email"].strip().lower()
        reason=("Archived contact" if c["archived"] else "No email address" if not email else
            "Invalid email address" if not re.fullmatch(r"\S+@[^\s@]+\.[^\s@]+",email) else
            "Email address is unsubscribed" if email in suppressed else
            "Marketing permission not confirmed" if c["email_permission"].strip().lower()!="subscribed" else
            "Missing first name" if not c["first_name"].strip() else "")
        c.update(email_key=email,eligible=not reason,reason=reason,revision=compact_json([c[k] for k in GROUP_COLUMNS.split(",")]))
    return contacts

def group_key(value):
    if not isinstance(value,str) or not re.fullmatch(r"[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}",value,re.I):
        raise GroupDraftError("Invalid group save reference.")
    return value.lower()

def group_receipt(conn,key):
    key=group_key(key)
    saved=conn.execute("SELECT id,audience FROM campaigns WHERE instr(audience,?)=1 ORDER BY id",("Group:"+key+";",)).fetchall()
    if not saved:return None
    meta=[group_metadata(row["audience"]) for row in saved]
    if any(m is None for m in meta) or any(m["fingerprint"]!=meta[0]["fingerprint"] or m["count"]!=meta[0]["count"] for m in meta) or len(saved)!=meta[0]["count"]:
        raise GroupDraftError("This saved group is incomplete. Review Campaigns before retrying.",409)
    return {"batch_key":key,"fingerprint":meta[0]["fingerprint"],"saved":len(saved),"ids":[row["id"] for row in saved]}

def create_group_drafts(conn,data):
    if not isinstance(data,dict) or any(k not in {"batch_key","template_id","values","recipients","confirmed"} for k in data):
        raise GroupDraftError("Unsupported group draft fields.")
    if data.get("confirmed") is not True:raise GroupDraftError("Review the occasion and recipients before saving.")
    key=group_key(data.get("batch_key"))
    templates=json.loads((STATIC_DIR/"message-templates.json").read_text(encoding="utf-8"))["items"]
    template=next((t for t in templates if t["id"]==data.get("template_id")),None)
    fields=sorted(set(re.findall(r"\{\{(\w+)\}\}",template["subject"]+template["body"]))) if template else []
    if not template or any(k not in {"first_name","agent_name","signature","holiday","topic"} for k in fields):
        raise GroupDraftError("Use this property or appointment template individually.")
    allowed=[k for k in fields if k!="first_name"]; values=data.get("values")
    if not isinstance(values,dict) or any(k not in allowed for k in values):raise GroupDraftError("Unsupported shared template fields.")
    normalized={}
    for k in allowed:
        value=values.get(k)
        if not isinstance(value,str) or not value.strip() or "\0" in value or len(value.encode("utf-16-le"))//2>(500 if k in {"signature","topic"} else 180):
            raise GroupDraftError("Fill the shared template blanks with short text.")
        normalized[k]=value.strip()
    targets=data.get("recipients")
    if not isinstance(targets,list) or not 1<=len(targets)<=500:raise GroupDraftError("Choose between 1 and 500 contact records.")
    ids=set(); recipients=[]
    for target in targets:
        if not isinstance(target,dict) or any(k not in {"id","revision"} for k in target) or type(target.get("id")) is not int or not 0<target["id"]<=9007199254740991 or target["id"] in ids or not isinstance(target.get("revision"),str) or not target["revision"] or len(target["revision"].encode("utf-16-le"))//2>1200:
            raise GroupDraftError("Invalid recipient selection.")
        ids.add(target["id"]);recipients.append({"id":target["id"],"revision":target["revision"]})
    recipients.sort(key=lambda c:c["id"])
    fingerprint=hashlib.sha256(compact_json({"template_id":template["id"],"values":normalized,"recipients":recipients}).encode()).hexdigest()
    conn.execute("BEGIN IMMEDIATE")
    previous=group_receipt(conn,key)
    if previous:
        if previous["fingerprint"]!=fingerprint:raise GroupDraftError("This save reference already belongs to another message.",409)
        return {**previous,"created":0,"already_saved":True}
    rows=campaign_audience(conn);by_id={c["id"]:c for c in rows}
    for target in recipients:
        if target["id"] not in by_id or by_id[target["id"]]["revision"]!=target["revision"]:raise GroupDraftError("Contacts changed. Refresh and review the audience again.",409)
    selected=[by_id[target["id"]] for target in recipients]
    if any(not c["eligible"] for c in selected):raise GroupDraftError("Some selected contacts are not eligible for an email campaign.")
    seen=set(); unique=[]
    for c in selected:
        if c["email_key"] not in seen:unique.append(c);seen.add(c["email_key"])
    if len(unique)>100:raise GroupDraftError("Choose no more than 100 different email addresses per group.")
    time=datetime.now(timezone.utc).isoformat(timespec="microseconds")
    for c in unique:
        content={**normalized,"first_name":c["first_name"]}
        fill=lambda text:re.sub(r"\{\{(\w+)\}\}",lambda m:content[m[1]],text)
        name=(template["name"]+" — "+(c["first_name"]+" "+c["last_name"]).strip())[:200]
        audience=f"Group:{key};{fingerprint};n={len(unique)};contact={c['id']};Subscribed"
        conn.execute("INSERT INTO campaigns(name,channel,audience,subject,body,status,created_at,updated_at) VALUES(?,'Email',?,?,?,'Draft',?,?)",(name,audience,fill(template["subject"]),fill(template["body"]),time,time))
    return {**group_receipt(conn,key),"created":len(unique),"already_saved":False,"duplicates":len(selected)-len(unique)}


def now() -> str:
    return datetime.now(timezone.utc).astimezone().replace(microsecond=0).isoformat()


def db() -> sqlite3.Connection:
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(DB_PATH, timeout=10)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys=ON")
    conn.execute("PRAGMA journal_mode=WAL")
    return conn


def initialize() -> None:
    BACKUP_DIR.mkdir(parents=True, exist_ok=True)
    with db() as conn:
        conn.executescript("""
        CREATE TABLE IF NOT EXISTS contacts (
          id INTEGER PRIMARY KEY,
          first_name TEXT NOT NULL,
          last_name TEXT NOT NULL DEFAULT '',
          email TEXT NOT NULL DEFAULT '',
          phone TEXT NOT NULL DEFAULT '',
          street_address TEXT NOT NULL DEFAULT '',
          address_line_2 TEXT NOT NULL DEFAULT '',
          city TEXT NOT NULL DEFAULT '',
          state TEXT NOT NULL DEFAULT '',
          postal_code TEXT NOT NULL DEFAULT '',
          type TEXT NOT NULL DEFAULT 'Prospect',
          stage TEXT NOT NULL DEFAULT 'New',
          source TEXT NOT NULL DEFAULT '',
          notes TEXT NOT NULL DEFAULT '',
          email_permission TEXT NOT NULL DEFAULT 'Not asked',
          last_contact_at TEXT,
          next_follow_up_at TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          archived INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE IF NOT EXISTS tasks (
          id INTEGER PRIMARY KEY,
          contact_id INTEGER REFERENCES contacts(id) ON DELETE SET NULL,
          title TEXT NOT NULL,
          due_at TEXT,
          priority TEXT NOT NULL DEFAULT 'Normal',
          completed_at TEXT,
          created_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS activities (
          id INTEGER PRIMARY KEY,
          contact_id INTEGER NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
          kind TEXT NOT NULL DEFAULT 'Note',
          summary TEXT NOT NULL,
          occurred_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS campaigns (
          id INTEGER PRIMARY KEY,
          name TEXT NOT NULL,
          channel TEXT NOT NULL DEFAULT 'Email',
          audience TEXT NOT NULL DEFAULT 'All opted-in contacts',
          subject TEXT NOT NULL DEFAULT '',
          body TEXT NOT NULL DEFAULT '',
          status TEXT NOT NULL DEFAULT 'Draft',
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS deals (
          id INTEGER PRIMARY KEY,
          contact_id INTEGER REFERENCES contacts(id) ON DELETE SET NULL,
          title TEXT NOT NULL,
          side TEXT NOT NULL DEFAULT 'Buyer',
          stage TEXT NOT NULL DEFAULT 'New Lead',
          property_address TEXT NOT NULL DEFAULT '',
          target_area TEXT NOT NULL DEFAULT '',
          price INTEGER NOT NULL DEFAULT 0,
          commission_rate REAL NOT NULL DEFAULT 3.0,
          inspection_date TEXT NOT NULL DEFAULT '',
          appraisal_date TEXT NOT NULL DEFAULT '',
          closing_date TEXT NOT NULL DEFAULT '',
          notes TEXT NOT NULL DEFAULT '',
          archived INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS settings (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL DEFAULT ''
        );
        CREATE INDEX IF NOT EXISTS idx_contacts_stage ON contacts(stage) WHERE archived=0;
        CREATE INDEX IF NOT EXISTS idx_contacts_follow_up ON contacts(next_follow_up_at) WHERE archived=0;
        CREATE INDEX IF NOT EXISTS idx_contacts_last_contact ON contacts(last_contact_at) WHERE archived=0;
        CREATE INDEX IF NOT EXISTS idx_tasks_due ON tasks(completed_at, due_at);
        CREATE INDEX IF NOT EXISTS idx_activities_contact ON activities(contact_id, occurred_at);
        CREATE INDEX IF NOT EXISTS idx_deals_stage ON deals(stage) WHERE archived=0;
        CREATE INDEX IF NOT EXISTS idx_deals_contact ON deals(contact_id) WHERE archived=0;
        CREATE INDEX IF NOT EXISTS idx_deals_closing ON deals(closing_date) WHERE archived=0;
        PRAGMA optimize;
        """)
        existing_columns = {item[1] for item in conn.execute("PRAGMA table_info(contacts)")}
        for column in ("street_address", "address_line_2", "city", "state", "postal_code", "birthday", "anniversary"):
            if column not in existing_columns:
                conn.execute(f"ALTER TABLE contacts ADD COLUMN {column} TEXT NOT NULL DEFAULT ''")


def rows(query: str, params: tuple = ()) -> list[dict]:
    with db() as conn:
        return [dict(row) for row in conn.execute(query, params).fetchall()]


def row(query: str, params: tuple = ()) -> dict | None:
    result = rows(query, params)
    return result[0] if result else None


def require(value: object, field: str) -> str:
    text = str(value or "").strip()
    if not text:
        raise ValueError(f"{field} is required")
    return text


DEAL_SIDES = {"Buyer", "Seller", "Dual", "Lease"}
DEAL_STAGES = {"New Lead", "Touring / Active", "Under Contract", "Closing", "Closed / Past Client"}


def valid_calendar_date(value: object, field: str) -> str:
    text = clean(value, 10)
    if not text:
        return ""
    if not re.fullmatch(r"\d{4}-\d{2}-\d{2}", text):
        raise ValueError(f"{field} must be a valid YYYY-MM-DD date")
    try:
        datetime.strptime(text, "%Y-%m-%d")
    except ValueError as exc:
        raise ValueError(f"{field} must be a valid YYYY-MM-DD date") from exc
    return text


def upcoming_occasions(days: int = 30) -> list[dict]:
    today_date = datetime.now().astimezone().date()
    contacts = rows("SELECT id,first_name,last_name,birthday,anniversary FROM contacts WHERE archived=0 AND (birthday!='' OR anniversary!='')")
    result = []
    for c in contacts:
        name = f"{c['first_name']} {c['last_name']}".strip()
        for col, kind in (("birthday", "Birthday"), ("anniversary", "Anniversary")):
            val = c.get(col) or ""
            if not re.fullmatch(r"\d{4}-\d{2}-\d{2}", val):
                continue
            month, day = int(val[5:7]), int(val[8:10])
            year = today_date.year
            for y in (year, year + 1):
                try:
                    occ = datetime(y, month, day).date()
                except ValueError:
                    occ = datetime(y, 2, 28).date()
                if occ >= today_date:
                    diff = (occ - today_date).days
                    if 0 <= diff <= days:
                        result.append({"contact_id": c["id"], "name": name, "kind": kind, "date": occ.isoformat(), "days_until": diff})
                    break
    result.sort(key=lambda o: (o["days_until"], o["name"]))
    return result


def parse_deal_fields(data: dict, partial: bool = False) -> dict:
    allowed = {"contact_id", "title", "side", "stage", "property_address", "target_area", "price", "commission_rate", "inspection_date", "appraisal_date", "closing_date", "notes", "archived"}
    if not isinstance(data, dict) or any(k not in allowed for k in data):
        raise ValueError("Unsupported deal field")
    out = {}
    for k in allowed:
        if partial and k not in data:
            continue
        v = data.get(k)
        if k == "contact_id":
            out[k] = int(v) if v not in (None, "") else None
        elif k == "title":
            out[k] = require(v, "title")[:200]
        elif k == "side":
            side = clean(v, 30) or "Buyer"
            if side not in DEAL_SIDES:
                raise ValueError("side must be Buyer, Seller, Dual, or Lease")
            out[k] = side
        elif k == "stage":
            stage = clean(v, 40) or "New Lead"
            if stage not in DEAL_STAGES:
                raise ValueError("Unsupported deal stage")
            out[k] = stage
        elif k == "price":
            raw = 0 if v in (None, "") else float(v)
            if raw < 0 or raw > 100_000_000:
                raise ValueError("price must be between 0 and 100,000,000")
            out[k] = round(raw)
        elif k == "commission_rate":
            raw = 3.0 if v in (None, "") else float(v)
            if raw < 0 or raw > 25:
                raise ValueError("commission_rate must be between 0 and 25")
            out[k] = round(raw, 2)
        elif k in ("inspection_date", "appraisal_date", "closing_date"):
            out[k] = valid_calendar_date(v, k)
        elif k == "archived":
            out[k] = int(bool(v)) if v is not None else 0
        else:
            out[k] = clean(v, 5000 if k == "notes" else 250)
    if not partial:
        out.setdefault("side", "Buyer")
        out.setdefault("stage", "New Lead")
        out.setdefault("price", 0)
        out.setdefault("commission_rate", 3.0)
        out.setdefault("archived", 0)
    return out


def deal_row(deal_id: int) -> dict | None:
    return row("""SELECT d.*, trim(COALESCE(c.first_name,'')||' '||COALESCE(c.last_name,'')) AS contact_name,
        COALESCE(c.phone,'') AS contact_phone, COALESCE(c.email,'') AS contact_email
        FROM deals d LEFT JOIN contacts c ON c.id=d.contact_id WHERE d.id=?""", (deal_id,))


def clean(value: object, limit: int = 5000) -> str:
    return str(value or "").strip()[:limit]


IMPORT_FIELDS = {
    "first_name": 100, "last_name": 100, "email": 250, "phone": 50,
    "street_address": 250, "address_line_2": 100, "city": 100,
    "state": 50, "postal_code": 30, "type": 50, "source": 100, "notes": 5000,
}


def import_contacts(incoming: object) -> dict:
    if not isinstance(incoming, list) or not incoming:
        raise ValueError("No contacts were found in that file")
    if len(incoming) > 5000:
        raise ValueError("Import up to 5,000 contacts at a time")
    prepared = []
    invalid = 0
    for index, item in enumerate(incoming, 1):
        if not isinstance(item, dict):
            invalid += 1
            continue
        contact = {}
        for field, limit in IMPORT_FIELDS.items():
            value = str(item.get(field) or "").strip()
            if len(value) > limit:
                raise ValueError(f"Import row {index}: {field} exceeds {limit} characters. Nothing was imported.")
            contact[field] = value
        if not contact["first_name"] and contact["last_name"]:
            contact["first_name"], contact["last_name"] = contact["last_name"], ""
        if not contact["first_name"]:
            invalid += 1
            continue
        contact["email"] = contact["email"].lower()
        contact["type"] = contact["type"] or "Prospect"
        contact["source"] = contact["source"] or "Imported contact"
        prepared.append(tuple(contact[field] for field in IMPORT_FIELDS))
    fields = ",".join(IMPORT_FIELDS)
    matches = " AND ".join(f"{field}=?" for field in IMPORT_FIELDS)
    placeholders = ",".join("?" for _ in IMPORT_FIELDS)
    imported = skipped = 0
    stamp = now()
    with closing(db()) as conn, conn:
        conn.execute("BEGIN IMMEDIATE")
        for values in prepared:
            # Shared household details do not establish that two people are the same.
            if conn.execute(f"SELECT id FROM contacts WHERE archived=0 AND {matches}", values).fetchone():
                skipped += 1
                continue
            conn.execute(
                f"INSERT INTO contacts({fields},stage,email_permission,created_at,updated_at) VALUES({placeholders},?,?,?,?)",
                (*values, "New", "Not asked", stamp, stamp),
            )
            imported += 1
    return {"imported": imported, "duplicates_skipped": skipped, "invalid_skipped": invalid}


def resolve_spoken_due_date(prompt: str, model_value: object) -> str:
    text = prompt.lower()
    today = datetime.now().astimezone().date()
    if re.search(r"\btoday\b", text):
        return today.isoformat()
    if re.search(r"\btomorrow\b", text):
        return (today + timedelta(days=1)).isoformat()
    weekdays = {name: index for index, name in enumerate(("monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"))}
    for name, target in weekdays.items():
        if re.search(rf"\b(?:this\s+|next\s+)?{name}\b", text):
            days = (target - today.weekday()) % 7
            return (today + timedelta(days=days or 7)).isoformat()
    return clean(model_value, 40)


ASSISTANT_MODES = {
    "crm": {
        "name": "CRM Actions",
        "model": ASSISTANT_MODEL,
        "system": "You are Matt's concise real-estate desk assistant. Help with follow-up wording, call plans, contact organization, and campaign drafts. Never claim to have sent email, changed records, or contacted anyone. Say when Matt must review or act.",
        "temperature": 0.3,
        "num_predict": 160,
    },
    "general": {
        "name": "General Assistant",
        "model": DISCUSSION_MODEL,
        "system": "You are Matt's private local assistant. Discuss ideas, explain choices, help plan work, and answer general questions in plain language. Be practical and concise. Do not claim to have changed records, sent messages, browsed the web, or completed actions that you did not actually perform.",
        "temperature": 0.45,
        "num_predict": 256,
    },
    "coach": {
        "name": "Follow-up Coach",
        "model": DISCUSSION_MODEL,
        "system": "You are Matt's real-estate follow-up coach. Help him prepare calls, handle objections, choose respectful next steps, and stay useful without being pushy. Ask one focused question when essential; otherwise give a short suggested approach and natural wording. Never claim to contact anyone or change CRM records.",
        "temperature": 0.4,
        "num_predict": 256,
    },
    "marketing": {
        "name": "Marketing Writer",
        "model": DISCUSSION_MODEL,
        "system": "You are Matt's real-estate marketing writer. Draft clear, warm, credible messages, mailers, social posts, and campaign ideas. Avoid hype, invented facts, legal promises, and unsupported market claims. Provide ready-to-edit copy and never claim it was sent or published.",
        "temperature": 0.55,
        "num_predict": 320,
    },
}


def assistant_mode(value: object) -> str:
    mode = clean(value, 30).lower() or "crm"
    return mode if mode in ASSISTANT_MODES else "crm"


def ask_qwen(prompt: str, mode: str = "crm", history: object = None) -> str:
    config = ASSISTANT_MODES[assistant_mode(mode)]
    messages = [{"role":"system", "content":config["system"]}]
    if isinstance(history, list):
        for item in history[-8:]:
            if not isinstance(item, dict) or item.get("role") not in {"user", "assistant"}:
                continue
            content = clean(item.get("content"), 2000)
            if content:
                messages.append({"role":item["role"], "content":content})
    messages.append({"role":"user", "content":prompt})
    request_data = json.dumps({"model":config["model"],"stream":False,"think":False,"keep_alive":"10m","messages":messages,"options":{"temperature":config["temperature"],"num_predict":config["num_predict"]}}).encode()
    req = urllib.request.Request("http://127.0.0.1:11434/api/chat", data=request_data, headers={"Content-Type":"application/json"})
    with urllib.request.urlopen(req, timeout=90) as response:
        answer = json.load(response).get("message", {}).get("content", "").strip()
    return re.sub(r"<think>[\s\S]*?</think>", "", answer).strip()


def transcribe_audio(payload: bytes, content_type: str) -> tuple[str, float]:
    if not payload:
        raise ValueError("No voice recording was received")
    suffix = ".ogg" if "ogg" in content_type else ".wav" if "wav" in content_type else ".webm"
    with tempfile.TemporaryDirectory(prefix="matt-realty-voice-") as temp_dir:
        source = Path(temp_dir) / f"request-input{suffix}"
        wav = Path(temp_dir) / "request.wav"
        source.write_bytes(payload)
        try:
            subprocess.run(
                ["ffmpeg", "-hide_banner", "-loglevel", "error", "-nostdin", "-y", "-i", str(source), "-vn", "-ac", "1", "-ar", "16000", "-c:a", "pcm_s16le", str(wav)],
                check=True, capture_output=True, timeout=30,
            )
            started = time.perf_counter()
            voice_binary = VOICE_BINARY if Path(VOICE_BINARY).exists() else "voxtype"
            result = subprocess.run(
                [voice_binary, "--config", str(VOICE_CONFIG), "transcribe", str(wav)],
                check=True, capture_output=True, text=True, timeout=120,
            )
            elapsed = time.perf_counter() - started
        except FileNotFoundError as exc:
            raise ValueError(f"Voice tool is unavailable: {exc.filename}") from exc
        except subprocess.TimeoutExpired as exc:
            raise ValueError("Voice transcription took too long. Please try a shorter request.") from exc
        except subprocess.CalledProcessError as exc:
            detail = exc.stderr or exc.stdout or ""
            if isinstance(detail, bytes):
                detail = detail.decode(errors="replace")
            raise ValueError(f"Voice transcription failed: {str(detail).strip()[-300:]}") from exc
    output = ANSI_ESCAPE.sub("", result.stdout)
    lines = [line.strip() for line in output.splitlines() if line.strip()]
    final_line = lines[-1] if lines else ""
    matches = re.findall(r'[Tt]ranscription completed in [\d.]+s:\s*"(.*)"\s*$', output, re.MULTILINE)
    transcript = final_line if final_line and "transcription completed in" not in final_line.lower() else (matches[-1].strip() if matches else "")
    if not transcript:
        raise ValueError("I didn't hear clear speech. Please try again a little closer to the microphone.")
    return transcript[:2000], elapsed


def synthesize_speech(text: str) -> bytes:
    speaker = shutil.which("espeak-ng") or shutil.which("espeak")
    if not speaker:
        raise ValueError("Spoken replies are not installed yet")
    spoken = clean(text, 1600)
    if not spoken:
        raise ValueError("There is no reply to speak")
    try:
        result = subprocess.run(
            [speaker, "--stdout", "--stdin", "-v", "en-us", "-s", "158", "-p", "45"],
            input=spoken.encode(),
            capture_output=True,
            timeout=30,
            check=True,
        )
    except (subprocess.TimeoutExpired, subprocess.CalledProcessError) as exc:
        raise ValueError("The spoken reply could not be generated") from exc
    return result.stdout


def action_preview(action: str, args: dict) -> str:
    if action == "create_contact":
        details = [clean(args.get("name"), 200), clean(args.get("relationship"), 50) or "Prospect"]
        if args.get("phone"): details.append(clean(args["phone"], 50))
        if args.get("email"): details.append(clean(args["email"], 250))
        address = ", ".join(filter(None, (
            clean(args.get("street_address"), 250),
            clean(args.get("address_line_2"), 100),
            clean(args.get("city"), 100),
            clean(args.get("state"), 50),
            clean(args.get("postal_code"), 30),
        )))
        if address: details.append(address)
        return "Create contact: " + " · ".join(details)
    if action == "create_followup":
        details = [clean(args.get("task"), 300)]
        if args.get("due_date"): details.append(f"Due {clean(args['due_date'], 40)}")
        if args.get("contact_name"): details.append(f"For {clean(args['contact_name'], 200)}")
        return "Create reminder: " + " · ".join(details)
    return "Review this request"


def stage_action(action: str, args: dict) -> str:
    token = uuid.uuid4().hex
    with PENDING_LOCK:
        cutoff = datetime.now().timestamp() - 600
        for old_token in [key for key, value in PENDING_ACTIONS.items() if value["created"] < cutoff]:
            PENDING_ACTIONS.pop(old_token, None)
        PENDING_ACTIONS[token] = {"action": action, "arguments": args, "created": datetime.now().timestamp()}
    return token


def execute_staged(token: str) -> dict:
    with PENDING_LOCK:
        pending = PENDING_ACTIONS.pop(token, None)
    if not pending or pending["created"] < datetime.now().timestamp() - 600:
        raise ValueError("That confirmation expired. Please say the request again.")
    action, args = pending["action"], pending["arguments"]
    if action == "create_contact":
        full_name = require(args.get("name"), "Contact name")
        parts = full_name.split(None, 1); first = parts[0]; last = parts[1] if len(parts) > 1 else ""
        stamp = now()
        with db() as conn:
            cur = conn.execute("""INSERT INTO contacts(first_name,last_name,email,phone,street_address,address_line_2,city,state,postal_code,type,stage,source,notes,email_permission,created_at,updated_at)
                VALUES(?,?,?,?,?,?,?,?,?,?,'New','Voice command',?,'Not asked',?,?)""", (
                    first, last, clean(args.get("email"),250), clean(args.get("phone"),50),
                    clean(args.get("street_address"),250), clean(args.get("address_line_2"),100),
                    clean(args.get("city"),100), clean(args.get("state"),50), clean(args.get("postal_code"),30),
                    clean(args.get("relationship"),50) or "Prospect", clean(args.get("notes")), stamp, stamp,
                ))
            item_id = cur.lastrowid
        return {"ok": True, "message": f"Created {full_name} as a new contact.", "contact_id": item_id}
    if action == "create_followup":
        title = require(args.get("task"), "Reminder")
        contact_name = clean(args.get("contact_name"), 200); contact_id = None
        if contact_name:
            match = row("SELECT id FROM contacts WHERE archived=0 AND lower(trim(first_name||' '||last_name))=lower(?) LIMIT 1", (contact_name,))
            contact_id = match["id"] if match else None
        with db() as conn:
            cur = conn.execute("INSERT INTO tasks(contact_id,title,due_at,priority,created_at) VALUES(?,?,?,?,?)", (contact_id, title, clean(args.get("due_date"),40) or None, clean(args.get("priority"),30) or "Normal", now()))
            item_id = cur.lastrowid
        return {"ok": True, "message": f"Created reminder: {title}.", "task_id": item_id}
    raise ValueError("That action is not allowed")


def backup() -> Path:
    stamp = datetime.now().strftime("%Y-%m-%d_%H%M%S_%f")
    target = BACKUP_DIR / f"realty-{stamp}.db"
    with closing(db()) as source, closing(sqlite3.connect(target)) as destination:
        source.backup(destination)
    cutoff = datetime.now() - timedelta(days=30)
    for item in BACKUP_DIR.glob("realty-*.db"):
        if datetime.fromtimestamp(item.stat().st_mtime) < cutoff:
            item.unlink(missing_ok=True)
    return target


class Handler(SimpleHTTPRequestHandler):
    server_version = "MattRealtyDesk/1.0"

    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=str(STATIC_DIR), **kwargs)

    def log_message(self, fmt, *args):
        print(f"[{now()}] {self.address_string()} {fmt % args}")

    def send_json(self, payload, status=200):
        data = json.dumps(payload, ensure_ascii=False).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(data)

    def send_bytes(self, data: bytes, content_type: str, status=200):
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(data)

    def body(self):
        length = int(self.headers.get("Content-Length", 0))
        if length > 10_000_000:
            raise ValueError("Request is too large")
        return json.loads(self.rfile.read(length) or b"{}")

    def binary_body(self, limit=15_000_000):
        length = int(self.headers.get("Content-Length", 0))
        if length <= 0:
            raise ValueError("No voice recording was received")
        if length > limit:
            raise ValueError("Voice recording is too large")
        return self.rfile.read(length)

    def end_headers(self):
        path = urlparse(self.path).path
        if not path.startswith("/api/"):
            if re.search(r"\.(?:css|js|mjs|svg|webp|json|png|woff2)$", path, re.I):
                self.send_header("Cache-Control", "private, max-age=60, must-revalidate")
            else:
                self.send_header("Cache-Control", "no-store")
            self.send_header("X-Content-Type-Options", "nosniff")
        super().end_headers()

    def do_GET(self):
        parsed = urlparse(self.path)
        path = parsed.path
        try:
            if path == "/api/health":
                return self.send_json({"ok": True, "database": str(DB_PATH), "time": now()})
            if path == "/api/desk":
                today = datetime.now().astimezone().date().isoformat()
                horizon30 = (datetime.now().astimezone().date() + timedelta(days=30)).isoformat()
                contacts = rows("SELECT * FROM contacts WHERE archived=0 ORDER BY updated_at DESC")
                tasks = rows("""SELECT t.*, trim(c.first_name||' '||c.last_name) AS contact_name
                    FROM tasks t LEFT JOIN contacts c ON c.id=t.contact_id
                    WHERE t.completed_at IS NULL ORDER BY due_at IS NULL, due_at, t.id DESC""")
                completed_tasks = rows("""SELECT t.*, trim(c.first_name||' '||c.last_name) AS contact_name
                    FROM tasks t LEFT JOIN contacts c ON c.id=t.contact_id
                    WHERE t.completed_at IS NOT NULL ORDER BY t.completed_at DESC LIMIT 30""")
                campaigns = rows("SELECT * FROM campaigns ORDER BY updated_at DESC")
                deals = rows("""SELECT d.*, trim(COALESCE(c.first_name,'')||' '||COALESCE(c.last_name,'')) AS contact_name,
                    COALESCE(c.phone,'') AS contact_phone, COALESCE(c.email,'') AS contact_email
                    FROM deals d LEFT JOIN contacts c ON c.id=d.contact_id
                    WHERE d.archived=0 ORDER BY d.closing_date='', d.closing_date ASC, d.updated_at DESC""")
                occasions = upcoming_occasions(30)
                active_deals = [d for d in deals if d["stage"] != "Closed / Past Client"]
                active_volume = sum(int(d.get("price") or 0) for d in active_deals)
                est_gci = round(sum((int(d.get("price") or 0) * float(d.get("commission_rate") or 0) / 100.0) for d in active_deals))
                closing_soon = sum(1 for d in active_deals if d.get("closing_date") and today <= d["closing_date"] <= horizon30)
                return self.send_json({
                    "summary": {
                        "contacts": len(contacts),
                        "active": sum(1 for c in contacts if c["stage"] in ("Active", "Under Contract")),
                        "due": sum(1 for t in tasks if not t["due_at"] or str(t["due_at"])[:10] <= today),
                        "overdueFollowUps": sum(1 for c in contacts if c["next_follow_up_at"] and str(c["next_follow_up_at"])[:10] <= today),
                        "activeDeals": len(active_deals),
                        "activeVolume": active_volume,
                        "estGci": est_gci,
                        "closingSoon": closing_soon,
                    },
                    "tasks": tasks,
                    "completedTasks": completed_tasks,
                    "contacts": contacts,
                    "deals": deals,
                    "campaigns": campaigns,
                    "occasions": occasions,
                    "timeZone": os.environ.get("MATT_REALTY_TZ", "America/New_York"),
                    "today": today,
                })
            if path == "/api/occasions":
                days = min(max(int(parse_qs(parsed.query).get("days", ["30"])[0] or 30), 1), 180)
                return self.send_json(upcoming_occasions(days))
            if path == "/api/deals":
                qs = parse_qs(parsed.query)
                archived = qs.get("archived", ["0"])[0]
                if archived not in ("0", "1"):
                    return self.send_json({"error": "archived must be 0 or 1"}, 400)
                stage = qs.get("stage", [""])[0].strip()
                contact_id = qs.get("contact_id", [""])[0].strip()
                sql = """SELECT d.*, trim(COALESCE(c.first_name,'')||' '||COALESCE(c.last_name,'')) AS contact_name,
                    COALESCE(c.phone,'') AS contact_phone, COALESCE(c.email,'') AS contact_email
                    FROM deals d LEFT JOIN contacts c ON c.id=d.contact_id WHERE d.archived=""" + archived
                params = []
                if stage:
                    sql += " AND d.stage=?"; params.append(stage)
                if contact_id:
                    sql += " AND d.contact_id=?"; params.append(int(contact_id))
                sql += " ORDER BY d.closing_date='', d.closing_date ASC, d.updated_at DESC"
                return self.send_json(rows(sql, tuple(params)))
            if path == "/api/summary":
                today = datetime.now().astimezone().date().isoformat()
                return self.send_json({
                    "contacts": row("SELECT COUNT(*) AS n FROM contacts WHERE archived=0")["n"],
                    "active": row("SELECT COUNT(*) AS n FROM contacts WHERE archived=0 AND stage IN ('Active','Under Contract')")["n"],
                    "due": row("SELECT COUNT(*) AS n FROM tasks WHERE completed_at IS NULL AND (due_at IS NULL OR date(due_at)<=date(?))", (today,))["n"],
                    "overdueFollowUps": row("SELECT COUNT(*) AS n FROM contacts WHERE archived=0 AND next_follow_up_at IS NOT NULL AND date(next_follow_up_at)<=date(?)", (today,))["n"],
                })
            if path == "/api/contacts":
                qs = parse_qs(parsed.query)
                q = qs.get("q", [""])[0].strip()
                stage = qs.get("stage", [""])[0].strip()
                contact_type = qs.get("type", [""])[0].strip()
                archived = qs.get("archived", ["0"])[0]
                quiet_raw = qs.get("quiet_days", [""])[0].strip()
                sort = qs.get("sort", ["updated"])[0].strip() or "updated"
                if archived not in ("0", "1"):
                    return self.send_json({"error": "archived must be 0 or 1"}, 400)
                sort_orders = {
                    "updated": "ORDER BY updated_at DESC",
                    "name": "ORDER BY lower(first_name), lower(last_name), id",
                    "followup": "ORDER BY next_follow_up_at IS NULL, next_follow_up_at, updated_at DESC",
                    "quiet": "ORDER BY COALESCE(NULLIF(last_contact_at,''), created_at) ASC, id",
                }
                if sort not in sort_orders:
                    return self.send_json({"error": "Unsupported sort option"}, 400)
                sql = "SELECT * FROM contacts WHERE archived=" + archived
                params = []
                if q:
                    sql += " AND (first_name||' '||last_name LIKE ? OR email LIKE ? OR phone LIKE ? OR street_address LIKE ? OR address_line_2 LIKE ? OR city LIKE ? OR state LIKE ? OR postal_code LIKE ?)"
                    params += [f"%{q}%"] * 8
                if stage:
                    sql += " AND stage=?"; params.append(stage)
                if contact_type:
                    sql += " AND type=?"; params.append(contact_type)
                if quiet_raw:
                    quiet_days = int(quiet_raw)
                    cutoff = (datetime.now().astimezone().date() - timedelta(days=quiet_days)).isoformat()
                    sql += " AND date(COALESCE(NULLIF(last_contact_at,''), created_at)) <= date(?)"
                    params.append(cutoff)
                sql += " " + sort_orders[sort]
                return self.send_json(rows(sql, tuple(params)))
            if path == "/api/tasks":
                include_completed = parse_qs(parsed.query).get("include_completed", ["0"])[0] == "1"
                if include_completed:
                    return self.send_json(rows("""SELECT t.*, trim(c.first_name||' '||c.last_name) AS contact_name
                        FROM tasks t LEFT JOIN contacts c ON c.id=t.contact_id
                        ORDER BY t.completed_at IS NOT NULL, t.due_at IS NULL, t.due_at, t.id DESC LIMIT 200"""))
                return self.send_json(rows("""SELECT t.*, trim(c.first_name||' '||c.last_name) AS contact_name
                    FROM tasks t LEFT JOIN contacts c ON c.id=t.contact_id
                    WHERE t.completed_at IS NULL ORDER BY due_at IS NULL, due_at, t.id DESC"""))
            if path == "/api/campaigns/audience":
                with db() as conn:return self.send_json(campaign_audience(conn))
            if path.startswith("/api/campaigns/batches/"):
                try:
                    with db() as conn:saved=group_receipt(conn,path.rsplit("/",1)[1])
                    return self.send_json(saved if saved else {"error":"No saved group found."},200 if saved else 404)
                except GroupDraftError as exc:return self.send_json({"error":str(exc)},exc.status)
            if path == "/api/campaigns":
                return self.send_json(rows("SELECT * FROM campaigns ORDER BY updated_at DESC"))
            if path.startswith("/api/contacts/") and path.endswith("/timeline"):
                cid = int(path.split("/")[3])
                return self.send_json({
                    "activities": rows("SELECT * FROM activities WHERE contact_id=? ORDER BY occurred_at DESC LIMIT 100", (cid,)),
                    "tasks": rows("SELECT * FROM tasks WHERE contact_id=? ORDER BY completed_at IS NOT NULL, due_at IS NULL, due_at, id DESC LIMIT 100", (cid,)),
                    "deals": rows("SELECT * FROM deals WHERE contact_id=? AND archived=0 ORDER BY updated_at DESC", (cid,)),
                })
            if path.startswith("/api/contacts/") and path.endswith("/activity"):
                cid = int(path.split("/")[3])
                return self.send_json(rows("SELECT * FROM activities WHERE contact_id=? ORDER BY occurred_at DESC", (cid,)))
            if path == "/api/export/contacts.csv":
                export_fields = ["first_name","last_name","email","phone","street_address","address_line_2","city","state","postal_code","type","stage","source","email_permission","birthday","anniversary","notes"]
                contacts = rows(f"SELECT {','.join(export_fields)} FROM contacts WHERE archived=0 ORDER BY last_name,first_name")
                output = io.StringIO(); writer = csv.DictWriter(output, fieldnames=export_fields)
                writer.writeheader(); writer.writerows(contacts)
                data = output.getvalue().encode()
                self.send_response(200); self.send_header("Content-Type", "text/csv; charset=utf-8"); self.send_header("Content-Disposition", "attachment; filename=matt-realty-contacts.csv"); self.send_header("Content-Length", str(len(data))); self.end_headers(); return self.wfile.write(data)
            return super().do_GET()
        except Exception as exc:
            return self.send_json({"error": str(exc)}, 400)

    def do_POST(self):
        path = urlparse(self.path).path
        try:
            if path == "/api/voice/transcribe":
                content_type = self.headers.get("Content-Type", "").split(";", 1)[0].lower()
                if content_type not in {"audio/webm", "audio/ogg", "audio/wav", "audio/x-wav"}:
                    raise ValueError("Unsupported voice recording format")
                transcript, elapsed = transcribe_audio(self.binary_body(), content_type)
                return self.send_json({"transcript": transcript, "transcription_seconds": round(elapsed, 1), "engine": VOICE_ENGINE, "model": VOICE_MODEL})
            data = self.body()
            if path == "/api/tts":
                return self.send_bytes(synthesize_speech(require(data.get("text"), "Reply")), "audio/wav")
            if path == "/api/contacts":
                stamp = now()
                values = (
                    require(data.get("first_name"), "First name"), clean(data.get("last_name"),100), clean(data.get("email"),250), clean(data.get("phone"),50),
                    clean(data.get("street_address"),250), clean(data.get("address_line_2"),100), clean(data.get("city"),100), clean(data.get("state"),50), clean(data.get("postal_code"),30),
                    clean(data.get("type"),50) or "Prospect", clean(data.get("stage"),50) or "New", clean(data.get("source"),100), clean(data.get("notes")),
                    clean(data.get("email_permission"),50) or "Not asked", clean(data.get("next_follow_up_at"),40) or None,
                    valid_calendar_date(data.get("birthday"), "birthday"), valid_calendar_date(data.get("anniversary"), "anniversary"), stamp, stamp,
                )
                with db() as conn:
                    cur = conn.execute("""INSERT INTO contacts(first_name,last_name,email,phone,street_address,address_line_2,city,state,postal_code,type,stage,source,notes,email_permission,next_follow_up_at,birthday,anniversary,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)""", values)
                    cid = cur.lastrowid
                return self.send_json(row("SELECT * FROM contacts WHERE id=?", (cid,)), 201)
            if path == "/api/deals":
                values = parse_deal_fields(data, partial=False)
                stamp = now()
                values["created_at"] = stamp
                values["updated_at"] = stamp
                cols = ",".join(values.keys())
                placeholders = ",".join("?" for _ in values)
                with db() as conn:
                    cur = conn.execute(f"INSERT INTO deals({cols}) VALUES({placeholders})", tuple(values.values()))
                    did = cur.lastrowid
                return self.send_json(deal_row(did), 201)
            if path == "/api/import/contacts":
                return self.send_json(import_contacts(data.get("contacts")), 201)
            if path == "/api/tasks":
                title = require(data.get("title"), "Task")
                with db() as conn:
                    cur = conn.execute("INSERT INTO tasks(contact_id,title,due_at,priority,created_at) VALUES(?,?,?,?,?)", (data.get("contact_id") or None, title, clean(data.get("due_at"),40) or None, clean(data.get("priority"),30) or "Normal", now()))
                    task_id = cur.lastrowid
                return self.send_json(row("SELECT * FROM tasks WHERE id=?", (task_id,)), 201)
            if path == "/api/campaigns/group-drafts":
                try:
                    with db() as conn:saved=create_group_drafts(conn,data)
                    return self.send_json(saved,201 if saved["created"] else 200)
                except GroupDraftError as exc:return self.send_json({"error":str(exc)},exc.status)
                except sqlite3.Error:return self.send_json({"error":"Group draft save failed."},500)
            if path == "/api/campaigns":
                if group_metadata(data.get("audience")):raise ValueError("Create groups with the recipient chooser, or copy as an individual draft.")
                stamp = now()
                with db() as conn:
                    cur = conn.execute("INSERT INTO campaigns(name,channel,audience,subject,body,status,created_at,updated_at) VALUES(?,?,?,?,?,'Draft',?,?)", (require(data.get("name"), "Campaign name"), clean(data.get("channel"),30) or "Email", clean(data.get("audience"),200) or "All opted-in contacts", clean(data.get("subject"),300), clean(data.get("body"),20000), stamp, stamp))
                    campaign_id = cur.lastrowid
                return self.send_json(row("SELECT * FROM campaigns WHERE id=?", (campaign_id,)), 201)
            if path.startswith("/api/contacts/") and path.endswith("/activity"):
                cid = int(path.split("/")[3]); summary = require(data.get("summary"), "Activity note")
                with db() as conn:
                    cur = conn.execute("INSERT INTO activities(contact_id,kind,summary,occurred_at) VALUES(?,?,?,?)", (cid, clean(data.get("kind"),30) or "Note", summary, now()))
                    conn.execute("UPDATE contacts SET last_contact_at=?,updated_at=? WHERE id=?", (now(), now(), cid))
                return self.send_json({"id": cur.lastrowid}, 201)
            if path == "/api/command/interpret":
                prompt = require(data.get("prompt"), "Voice command")[:2000]
                mode = assistant_mode(data.get("mode"))
                if mode != "crm":
                    try:
                        answer = ask_qwen(prompt, mode, data.get("history"))
                        config = ASSISTANT_MODES[mode]
                        return self.send_json({"kind":"answer", "answer":answer or "I couldn't form an answer. Please try a shorter request.", "mode":mode, "assistant":config["name"], "delegated_to":config["model"]})
                    except (urllib.error.URLError, TimeoutError):
                        return self.send_json({"error":"The local discussion model is waking up or unavailable. Try again in a moment."}, 503)
                from needle_router import interpret
                try:
                    routed = interpret(prompt)
                except Exception as exc:
                    print(f"Needle routing error: {exc}")
                    return self.send_json({"error":"The command router is still starting or unavailable. Try again in a moment."}, 503)
                action = routed.get("action")
                args = routed.get("arguments") or {}
                confidence = routed.get("confidence")
                if action == "create_followup":
                    args["due_date"] = resolve_spoken_due_date(prompt, args.get("due_date"))
                if not action:
                    return self.send_json({"kind":"unsupported", "message":"I couldn't match that to a safe action. Try asking a shorter question or use one of the examples.", "confidence":confidence})
                if action in {"create_contact", "create_followup"}:
                    token = stage_action(action, args)
                    return self.send_json({"kind":"confirmation", "action":action, "preview":action_preview(action,args), "token":token, "confidence":confidence})
                if action == "search_contacts":
                    query = require(args.get("query"), "Search")[:200]
                    found = rows("""SELECT id,first_name,last_name,email,phone,street_address,address_line_2,city,state,postal_code,type,stage,next_follow_up_at FROM contacts
                        WHERE archived=0 AND (first_name||' '||last_name LIKE ? OR email LIKE ? OR phone LIKE ? OR type LIKE ? OR stage LIKE ? OR street_address LIKE ? OR city LIKE ? OR state LIKE ? OR postal_code LIKE ?)
                        ORDER BY updated_at DESC LIMIT 10""", tuple([f"%{query}%"] * 9))
                    return self.send_json({"kind":"search", "query":query, "results":found, "confidence":confidence})
                if action in {"draft_message", "ask_assistant"}:
                    delegated = clean(args.get("request") or args.get("question") or prompt, 2000)
                    try:
                        answer = ask_qwen(delegated, "crm")
                        return self.send_json({"kind":"answer", "answer":answer or "I couldn't form an answer. Please try a shorter request.", "delegated_to":"Local Qwen", "confidence":confidence})
                    except (urllib.error.URLError, TimeoutError):
                        return self.send_json({"error":"The local assistant is waking up or unavailable. Try again in a moment."}, 503)
                return self.send_json({"kind":"unsupported", "message":"That action is not enabled yet."})
            if path == "/api/command/execute":
                return self.send_json(execute_staged(require(data.get("token"), "Confirmation token")), 201)
            if path == "/api/assistant":
                prompt = require(data.get("prompt"), "Message")[:2000]
                mode = assistant_mode(data.get("mode"))
                try:
                    answer = ask_qwen(prompt, mode, data.get("history"))
                    return self.send_json({"answer": answer or "I couldn't form an answer. Please try a shorter request.", "mode":mode})
                except (urllib.error.URLError, TimeoutError):
                    return self.send_json({"error":"The local assistant is waking up or unavailable. Try again in a moment."}, 503)
            if path == "/api/backup":
                return self.send_json({"ok": True, "file": backup().name})
            return self.send_json({"error": "Not found"}, 404)
        except (ValueError, KeyError, sqlite3.Error) as exc:
            return self.send_json({"error": str(exc)}, 400)

    def do_PATCH(self):
        path = urlparse(self.path).path
        try:
            data = self.body()
            if path.startswith("/api/campaigns/"):
                cid = int(path.rsplit("/",1)[1])
                if not isinstance(data,dict): raise ValueError("JSON object required")
                limits = {"name":200,"channel":30,"audience":200,"subject":300,"body":20000}
                if any(key not in {*limits,"expected_updated_at"} for key in data):
                    raise ValueError("Unsupported draft field")
                updates = {}
                for key,limit in limits.items():
                    if key in data:
                        value = data[key]
                        if not isinstance(value,str) or len(value)>limit or "\x00" in value:
                            raise ValueError("Invalid or oversized draft field")
                        if key=="name" and not value.strip(): raise ValueError("Campaign name is required")
                        updates[key] = value
                if not updates: raise ValueError("No supported draft fields")
                expected = data.get("expected_updated_at")
                if not isinstance(expected,str) or not expected or len(expected)>40:
                    raise ValueError("Invalid draft revision")
                with db() as conn:
                    current = conn.execute("SELECT * FROM campaigns WHERE id=?",(cid,)).fetchone()
                    if current is None: return self.send_json({"error":"Draft not found"},404)
                    if not group_metadata(current["audience"]) and group_metadata(data.get("audience")):raise ValueError("Create groups with the recipient chooser.")
                    if group_metadata(current["audience"]) and "channel" in data and data["channel"]!=current["channel"]:raise ValueError("Group email channels cannot be changed here. Create a copy instead.")
                    if group_metadata(current["audience"]) and "audience" in data and data["audience"]!=current["audience"]:raise ValueError("Group recipients cannot be changed here. Create a new copy instead.")
                    if current["status"]!="Draft": return self.send_json({"error":"Only drafts can be edited. Create a copy instead."},409)
                    updates["updated_at"] = datetime.now().astimezone().isoformat(timespec="microseconds")
                    fields = ",".join(f"{key}=?" for key in updates)
                    sql = f"UPDATE campaigns SET {fields} WHERE id=? AND status='Draft'"
                    params = [*updates.values(),cid]
                    sql += " AND updated_at=?"; params.append(expected)
                    result = conn.execute(sql,params)
                    if not result.rowcount: return self.send_json({"error":"This draft changed elsewhere. Reopen it before saving."},409)
                return self.send_json(row("SELECT * FROM campaigns WHERE id=?",(cid,)))
            if path.startswith("/api/deals/"):
                did = int(path.rsplit("/", 1)[1])
                if not deal_row(did):
                    return self.send_json({"error": "Not found"}, 404)
                updates = parse_deal_fields(data, partial=True)
                if not updates:
                    raise ValueError("No supported fields")
                updates["updated_at"] = now()
                fields_sql = ",".join(f"{k}=?" for k in updates)
                with db() as conn:
                    conn.execute(f"UPDATE deals SET {fields_sql} WHERE id=?", (*updates.values(), did))
                return self.send_json(deal_row(did))
            if path.startswith("/api/tasks/"):
                task_id = int(path.rsplit("/",1)[1])
                updates = {}
                if "completed" in data:
                    updates["completed_at"] = now() if data.get("completed") else None
                if "due_at" in data:
                    updates["due_at"] = clean(data.get("due_at"), 40) or None
                if "title" in data:
                    updates["title"] = require(data.get("title"), "title")[:300]
                if "priority" in data:
                    prio = clean(data.get("priority"), 30) or "Normal"
                    if prio not in {"Low", "Normal", "High"}:
                        raise ValueError("priority must be Low, Normal, or High")
                    updates["priority"] = prio
                if not updates:
                    raise ValueError("No supported fields")
                fields_sql = ",".join(f"{k}=?" for k in updates)
                with db() as conn:
                    conn.execute(f"UPDATE tasks SET {fields_sql} WHERE id=?", (*updates.values(), task_id))
                return self.send_json({"ok": True, "task": row("SELECT * FROM tasks WHERE id=?", (task_id,))})
            if path.startswith("/api/contacts/"):
                cid = int(path.rsplit("/",1)[1]); allowed = {"first_name","last_name","email","phone","street_address","address_line_2","city","state","postal_code","type","stage","source","notes","email_permission","next_follow_up_at","birthday","anniversary","archived"}
                updates = {}
                for k, v in data.items():
                    if k not in allowed:
                        continue
                    if k == "archived":
                        updates[k] = int(bool(v))
                    elif k in ("birthday", "anniversary"):
                        updates[k] = valid_calendar_date(v, k)
                    else:
                        updates[k] = clean(v)
                if not updates: raise ValueError("No supported fields")
                updates["updated_at"] = now(); fields = ",".join(f"{k}=?" for k in updates)
                with db() as conn: conn.execute(f"UPDATE contacts SET {fields} WHERE id=?", (*updates.values(), cid))
                return self.send_json(row("SELECT * FROM contacts WHERE id=?", (cid,)))
            return self.send_json({"error":"Not found"},404)
        except (ValueError, sqlite3.Error) as exc:
            return self.send_json({"error": str(exc)}, 400)


if __name__ == "__main__":
    initialize()
    print(f"Matt Realty Desk listening on http://{HOST}:{PORT}")
    ThreadingHTTPServer((HOST, PORT), Handler).serve_forever()
