# Organizations

**Organizations** allow teams to collaborate under a shared workspace boundary. Members can share applications, projects, policies, and billing resources. Access your organization settings at **Dashboard → Organizations** (`/dashboard/organization`).

An organization is separate from your personal user account. You can create an organization, accept invitations to multiple organizations, and switch between them using the organization selector.

---

## Roles and permissions

Organizations provide role-based access control to ensure team members have appropriate permissions:

| Role | Responsibilities | Key capabilities |
| --- | --- | --- |
| **Owner** | Primary organization authority | Full control: organization lifecycle, billing, transfers, and policies. |
| **Admin** | Workspace management | Inviting and managing members, assigning roles, configuring shared resources. |
| **Developer** | Product development | Creating applications, running builds, inspecting files, and downloading code. |
| **Security** | Quality and governance | Reviewing compliance reports, setting approval requirements, and managing audit logs. |
| **Billing Admin** | Financial management | Managing subscriptions, credit packs, and downloading invoices. |
| **Viewer** | Stakeholder review | Browsing applications, inspecting previews, and viewing completed builds (read-only). |

---

## Managing team members

### Inviting new members

1. Open **Organizations → Members & invites**.
2. Click **Invite member** and enter the colleague's email address.
3. Select an appropriate role for the new member.
4. The recipient receives an invitation link. Upon signing in, they join the organization with their assigned role.

Invitations remain pending until accepted or revoked by an administrator or owner.

### Updating roles and access

Owners and administrators can update member roles or suspend access at any time from the **Members & invites** tab.

---

## Shared billing and credits

When working inside an organization:

- **Pooled credits:** Monthly subscription credits and purchased credit packs belong to the organization and can be used by all authorized team members.
- **Unified billing:** Invoices and payment history are consolidated under the organization, giving administrators full visibility into spending.
- **Enterprise agreements:** Organizations with enterprise contracts can configure custom credit pools and centralized payment terms.

---

## Governance and audit trail

- **Audit logging:** Important organization events (such as member invitations, role changes, and policy updates) are recorded in the **Audit log** for administrative review and compliance tracking.
- **Resource protection:** Critical administrative operations (such as transferring ownership or deleting an organization) require explicit owner authorization.

Related: [Plans and billing](billing.md) | [Security and data](security-and-data.md) | [Understanding your workspace](workspace.md)
