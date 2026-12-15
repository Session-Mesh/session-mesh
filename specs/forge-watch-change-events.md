# Track more changes on approved forge watches

An approved GitHub pull request or GitLab merge request watch reports changes to the head
commit, target branch, approvals, and CI results in the same inbox as comments and state
changes. The watch retains its existing recipient, account, authorization, and schedule.
This change builds on the forge credentials and multi-account stack in #726.

## Event behavior

- Record the current head and target branch on the first observation. A later observed head
  or target difference produces one notice per changed field. A change back to an earlier
  value produces a new notice. A poll can miss intermediate states between observations.
- Observe GitHub approvals from the pull request's submitted reviews and GitLab approvals
  from the merge request's approval response. Continue delivering existing discussion
  events. A first observation of an approval source establishes its baseline.
- Observe completed CI results associated with the watched request. Pending results are
  recorded so a later completion can produce a notice. A result already present in the
  first successful snapshot is part of the baseline.
- On upgrade, establish a baseline independently for each additional signal. On resume,
  establish a fresh baseline, as for the original event streams. An unavailable source
  preserves its last successful state and leaves other streams eligible for delivery.
- Update the watch snapshot and insert the corresponding notices' event records in one
  transaction. Use the existing pending, receipt, acknowledgement, and event limit paths.

## Read scope

The existing credential and exact active watch authorize each HTTPS GET. GitLab reads
approvals and pipelines under the approved merge request. On GitHub, any commit-scoped CI
read uses the same repository and the head obtained from the approved pull request in that
poll. A credential without permission for an additional optional endpoint continues to
receive events from the sources it can read.

Use the existing response bounds, pagination bounds, revalidation cache, and quota handling.
Notices link to the approved request and avoid including raw provider response data.

## Provider data

- GitHub uses the pull request's `head.sha`, `base.ref`, and approved reviews. CI results
  come from completed GitHub Actions workflow runs in the watched repository for the observed
  head commit. A pull-request workflow must identify the watched pull request. A push workflow
  without a pull-request association can also qualify on that head. An observed completion
  identifies a run and its attempt. The endpoint requires
  Actions read access on the watched repository. [Workflow runs API](https://docs.github.com/en/rest/actions/workflow-runs#list-workflow-runs-for-a-repository)
- GitLab uses the merge request's `sha` and `target_branch`, the approver identities from
  its approvals endpoint, and the statuses from its pipeline list. [Approvals API](https://docs.gitlab.com/api/merge_request_approvals/#retrieve-approval-state-for-a-merge-request) · [Pipeline list](https://docs.gitlab.com/api/merge_requests/#list-merge-request-pipelines)
