"""Runtime proof fixture. It is not a generation template."""

import hashlib
import hmac
import os
import time
from typing import Any

import psycopg
from fastapi import FastAPI, Header, HTTPException
from psycopg.rows import dict_row
from pydantic import BaseModel

DATABASE_URL = os.environ.get("DATABASE_URL")
APP_SESSION_SECRET = os.environ.get("APP_SESSION_SECRET")
if not DATABASE_URL or not APP_SESSION_SECRET:
    raise SystemExit(1)

app = FastAPI()


def same(left: str, right: str) -> bool:
    raw_left = left.encode()
    raw_right = right.encode()
    if len(raw_left) != len(raw_right):
        return False
    return hmac.compare_digest(raw_left, raw_right)


def connect():
    return psycopg.connect(DATABASE_URL, row_factory=dict_row)


def sign(role: str, email: str, exp: int) -> str:
    body = f"{role}|{email}|{exp}"
    digest = hmac.new(APP_SESSION_SECRET.encode(), body.encode(), hashlib.sha256).hexdigest()
    return f"{body}|{digest}"


def current_user(authorization: str | None) -> dict[str, str]:
    if not authorization or not authorization.startswith("Bearer "):
        raise HTTPException(status_code=401, detail="Sign in required")
    parts = authorization.removeprefix("Bearer ").strip().split("|")
    if len(parts) != 4:
        raise HTTPException(status_code=401, detail="Invalid token")
    role, email, exp, digest = parts
    if not same(sign(role, email, int(exp)).rsplit("|", 1)[1], digest):
        raise HTTPException(status_code=401, detail="Invalid token")
    if int(exp) < int(time.time()):
        raise HTTPException(status_code=401, detail="Expired token")
    if role not in {"admin", "member"}:
        raise HTTPException(status_code=403, detail="Unknown role")
    return {"role": role, "email": email}


class Login(BaseModel):
    email: str
    password: str


class ProjectIn(BaseModel):
    name: str


class TaskIn(BaseModel):
    project_id: int
    title: str


class AssignIn(BaseModel):
    assignee: str


class StatusIn(BaseModel):
    status: str


@app.get("/health")
def health() -> dict[str, bool]:
    with connect() as conn:
        row = conn.execute("SELECT 1 AS ok").fetchone()
    return {"ok": bool(row and row["ok"] == 1)}


@app.post("/login")
def login(body: Login) -> dict[str, str]:
    with connect() as conn:
        row = conn.execute("SELECT email, role, password FROM users WHERE email = %s", (body.email,)).fetchone()
    if not row or not same(str(row["password"]), body.password):
        raise HTTPException(status_code=401, detail="Invalid credentials")
    exp = int(time.time()) + 3600
    return {"token": sign(str(row["role"]), str(row["email"]), exp), "role": str(row["role"]), "email": str(row["email"])}


@app.get("/projects")
def list_projects(authorization: str | None = Header(default=None)) -> dict[str, Any]:
    current_user(authorization)
    with connect() as conn:
        rows = conn.execute("SELECT id, name FROM projects ORDER BY id").fetchall()
    return {"projects": rows}


@app.post("/projects")
def create_project(body: ProjectIn, authorization: str | None = Header(default=None)) -> dict[str, Any]:
    user = current_user(authorization)
    if user["role"] != "admin":
        raise HTTPException(status_code=403, detail="Admin role required")
    name = body.name.strip()
    if not name:
        raise HTTPException(status_code=400, detail="Name required")
    with connect() as conn:
        row = conn.execute("INSERT INTO projects (name) VALUES (%s) RETURNING id, name", (name,)).fetchone()
    if not row:
        raise HTTPException(status_code=500, detail="Project was not stored")
    return dict(row)


@app.get("/tasks")
def list_tasks(status: str | None = None, assignee: str | None = None, authorization: str | None = Header(default=None)) -> dict[str, Any]:
    current_user(authorization)
    query = "SELECT id, project_id, title, status, assignee FROM tasks WHERE 1=1"
    params: list[Any] = []
    if status:
        query += " AND status = %s"
        params.append(status)
    if assignee:
        query += " AND assignee = %s"
        params.append(assignee)
    query += " ORDER BY id"
    with connect() as conn:
        rows = conn.execute(query, params).fetchall()
    return {"tasks": rows}


@app.post("/tasks")
def create_task(body: TaskIn, authorization: str | None = Header(default=None)) -> dict[str, Any]:
    current_user(authorization)
    title = body.title.strip()
    if not title:
        raise HTTPException(status_code=400, detail="Title required")
    with connect() as conn:
        project = conn.execute("SELECT id FROM projects WHERE id = %s", (body.project_id,)).fetchone()
        if not project:
            raise HTTPException(status_code=404, detail="Project not found")
        row = conn.execute(
            "INSERT INTO tasks (project_id, title, status) VALUES (%s, %s, 'queued') RETURNING id, project_id, title, status, assignee",
            (body.project_id, title),
        ).fetchone()
    if not row:
        raise HTTPException(status_code=500, detail="Task was not stored")
    return dict(row)


@app.post("/tasks/{task_id}/assign")
def assign_task(task_id: int, body: AssignIn, authorization: str | None = Header(default=None)) -> dict[str, Any]:
    current_user(authorization)
    with connect() as conn:
        row = conn.execute(
            "UPDATE tasks SET assignee = %s WHERE id = %s RETURNING id, project_id, title, status, assignee",
            (body.assignee, task_id),
        ).fetchone()
    if not row:
        raise HTTPException(status_code=404, detail="Task not found")
    return dict(row)


@app.post("/tasks/{task_id}/status")
def change_status(task_id: int, body: StatusIn, authorization: str | None = Header(default=None)) -> dict[str, Any]:
    current_user(authorization)
    if body.status not in {"queued", "doing", "done"}:
        raise HTTPException(status_code=400, detail="Unknown status")
    with connect() as conn:
        row = conn.execute(
            "UPDATE tasks SET status = %s WHERE id = %s RETURNING id, project_id, title, status, assignee",
            (body.status, task_id),
        ).fetchone()
    if not row:
        raise HTTPException(status_code=404, detail="Task not found")
    return dict(row)


@app.get("/dashboard")
def dashboard(authorization: str | None = Header(default=None)) -> dict[str, int]:
    user = current_user(authorization)
    with connect() as conn:
        projects = conn.execute("SELECT COUNT(*) AS n FROM projects").fetchone()
        tasks = conn.execute("SELECT COUNT(*) AS n FROM tasks").fetchone()
        done = conn.execute("SELECT COUNT(*) AS n FROM tasks WHERE status = 'done'").fetchone()
        assigned = conn.execute("SELECT COUNT(*) AS n FROM tasks WHERE assignee = %s", (user["email"],)).fetchone()
    return {
        "projects": int(projects["n"]) if projects else 0,
        "tasks": int(tasks["n"]) if tasks else 0,
        "done": int(done["n"]) if done else 0,
        "assigned": int(assigned["n"]) if assigned else 0,
    }
