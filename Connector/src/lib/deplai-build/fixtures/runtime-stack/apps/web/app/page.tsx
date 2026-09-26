'use client';

import { useEffect, useState, type FormEvent } from 'react';

type Project = { id: number; name: string };
type Task = { id: number; project_id: number; title: string; status: string; assignee: string | null };
type Dashboard = { projects: number; tasks: number; done: number; assigned: number };
type Session = { token: string; role: string; email: string };

const people = ['admin@preview.local', 'member@preview.local'];

async function api(path: string, token: string, method = 'GET', body?: unknown): Promise<Response> {
  return fetch(`/backend${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    cache: 'no-store',
  });
}

export default function Page() {
  const [session, setSession] = useState<Session | null>(null);
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [projects, setProjects] = useState<Project[]>([]);
  const [tasks, setTasks] = useState<Task[]>([]);
  const [dashboard, setDashboard] = useState<Dashboard | null>(null);
  const [projectName, setProjectName] = useState('');
  const [title, setTitle] = useState('');
  const [projectId, setProjectId] = useState('');
  const [filter, setFilter] = useState('all');
  const [error, setError] = useState('');

  async function load(next: Session, status = filter) {
    const query = status === 'all' ? '' : `?status=${encodeURIComponent(status)}`;
    const [projectResponse, taskResponse, dashboardResponse] = await Promise.all([
      api('/projects', next.token),
      api(`/tasks${query}`, next.token),
      api('/dashboard', next.token),
    ]);
    if (projectResponse.ok) setProjects(await projectResponse.json().then(body => body.projects as Project[]));
    if (taskResponse.ok) setTasks(await taskResponse.json().then(body => body.tasks as Task[]));
    if (dashboardResponse.ok) setDashboard(await dashboardResponse.json() as Dashboard);
  }

  useEffect(() => {
    const token = sessionStorage.getItem('preview-token');
    const role = sessionStorage.getItem('preview-role');
    const stored = sessionStorage.getItem('preview-email');
    if (!token || !role || !stored) return;
    const next = { token, role, email: stored };
    setSession(next);
    void load(next, 'all');
  }, []);

  async function signIn(event: FormEvent) {
    event.preventDefault();
    setError('');
    const response = await fetch('/backend/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password }),
    });
    if (!response.ok) {
      setError('Sign in was rejected.');
      return;
    }
    const body = await response.json() as Session;
    sessionStorage.setItem('preview-token', body.token);
    sessionStorage.setItem('preview-role', body.role);
    sessionStorage.setItem('preview-email', body.email);
    setSession(body);
    await load(body, 'all');
  }

  async function createProject(event: FormEvent) {
    event.preventDefault();
    if (!session) return;
    setError('');
    const response = await api('/projects', session.token, 'POST', { name: projectName });
    if (!response.ok) {
      setError(response.status === 403 ? 'Admin role required' : 'Project was not created.');
      return;
    }
    setProjectName('');
    await load(session);
  }

  async function createTask(event: FormEvent) {
    event.preventDefault();
    if (!session || !projectId) return;
    setError('');
    const response = await api('/tasks', session.token, 'POST', { project_id: Number(projectId), title });
    if (!response.ok) {
      setError('Task was not created.');
      return;
    }
    setTitle('');
    await load(session);
  }

  async function assign(task: Task, assignee: string) {
    if (!session) return;
    const response = await api(`/tasks/${task.id}/assign`, session.token, 'POST', { assignee });
    if (!response.ok) {
      setError('Assignment was not saved.');
      return;
    }
    await load(session);
  }

  async function changeStatus(task: Task, status: string) {
    if (!session) return;
    const response = await api(`/tasks/${task.id}/status`, session.token, 'POST', { status });
    if (!response.ok) {
      setError('Status was not saved.');
      return;
    }
    await load(session);
  }

  return (
    <main>
      <h1>Team projects</h1>
      {error ? <p role="alert">{error}</p> : null}
      {!session ? (
        <form onSubmit={signIn}>
          <label htmlFor="email">Email</label>
          <input id="email" value={email} onChange={event => setEmail(event.target.value)} autoComplete="username" />
          <label htmlFor="password">Password</label>
          <input id="password" type="password" value={password} onChange={event => setPassword(event.target.value)} autoComplete="current-password" />
          <button type="submit">Sign in</button>
        </form>
      ) : (
        <>
          <p data-testid="current-user">{session.email}</p>
          <nav aria-label="Primary">
            <button type="button" onClick={() => { void load(session); document.getElementById('dashboard')?.scrollIntoView(); }}>Dashboard</button>
            <button type="button" onClick={() => document.getElementById('projects')?.scrollIntoView()}>Projects</button>
            <button type="button" onClick={() => document.getElementById('tasks')?.scrollIntoView()}>Tasks</button>
          </nav>
          <section id="dashboard">
            <h2>Dashboard</h2>
            <p>Projects <strong data-testid="dashboard-projects">{dashboard?.projects ?? 0}</strong></p>
            <p>Tasks <strong data-testid="dashboard-tasks">{dashboard?.tasks ?? 0}</strong></p>
            <p>Done <strong data-testid="dashboard-done">{dashboard?.done ?? 0}</strong></p>
            <p>Assigned <strong data-testid="dashboard-assigned">{dashboard?.assigned ?? 0}</strong></p>
          </section>
          <section id="projects">
            <h2>Projects</h2>
            <form onSubmit={createProject}>
              <label htmlFor="project-name">Project name</label>
              <input id="project-name" value={projectName} onChange={event => setProjectName(event.target.value)} />
              <button type="submit">Create project</button>
            </form>
            {projects.length === 0 ? <p>No projects yet</p> : (
              <ul>
                {projects.map(project => <li key={project.id} data-testid="project-row">{project.name}</li>)}
              </ul>
            )}
          </section>
          <section id="tasks">
            <h2>Tasks</h2>
            <form onSubmit={createTask}>
              <label htmlFor="task-title">Task title</label>
              <input id="task-title" value={title} onChange={event => setTitle(event.target.value)} />
              <label htmlFor="task-project">Task project</label>
              <select id="task-project" value={projectId} onChange={event => setProjectId(event.target.value)}>
                <option value="">Choose a project</option>
                {projects.map(project => <option key={project.id} value={project.id}>{project.name}</option>)}
              </select>
              <button type="submit">Create task</button>
            </form>
            <label htmlFor="status-filter">Status filter</label>
            <select id="status-filter" value={filter} onChange={event => { setFilter(event.target.value); void load(session, event.target.value); }}>
              <option value="all">All</option>
              <option value="queued">queued</option>
              <option value="doing">doing</option>
              <option value="done">done</option>
            </select>
            <ul>
              {tasks.map(task => (
                <li key={task.id} data-testid="task-row">
                  <span data-testid="task-title">{task.title}</span>
                  <label htmlFor={`assignee-${task.id}`}>Assignee</label>
                  <select id={`assignee-${task.id}`} value={task.assignee ?? ''} onChange={event => void assign(task, event.target.value)}>
                    <option value="">Unassigned</option>
                    {people.map(person => <option key={person} value={person}>{person}</option>)}
                  </select>
                  <label htmlFor={`status-${task.id}`}>Status</label>
                  <select id={`status-${task.id}`} value={task.status} onChange={event => void changeStatus(task, event.target.value)}>
                    <option value="queued">queued</option>
                    <option value="doing">doing</option>
                    <option value="done">done</option>
                  </select>
                </li>
              ))}
            </ul>
          </section>
        </>
      )}
    </main>
  );
}
