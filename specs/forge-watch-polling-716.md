# Adaptive forge polling (#716)

## Startup notice

The native owner listing reports an allowlisted `forgeWatch.startupNotice` code from its
first response when forge watch stays off. The main page shows a localized status notice with
instructions for a missing or unsuitable credential directory, or directs the owner to the
startup logs when initialization fails. The missing-directory notice links to the GitHub.com and
GitLab.com token creation pages. The GitLab.com link preselects the `read_api` scope.
The payload carries only the code. A successful
start leaves the page silent, including when a particular forge host has no credential file.

## API survey and decision

Keep independent REST reads of every page, including the page after a full
100-item page. A new reply in an old discussion can leave the first page
unchanged. A pull's updated_at is no cursor for its child collections.
GitHub [issue comments](https://docs.github.com/en/rest/issues/comments)
support since, but [reviews](https://docs.github.com/en/rest/pulls/reviews)
have no equivalent filter. An old pending review can become visible.
GitLab [discussions](https://docs.gitlab.com/api/discussions/) aggregate
notes including inline replies, while [state events](https://docs.gitlab.com/api/resource_state_events/)
carry separate transition IDs. Retain all five GitHub and three GitLab
streams, their pagination bounds and existing deduplication.

[Notifications](https://docs.github.com/en/rest/activity/notifications)
depend on subscriptions and group activity by thread. The
[events feed](https://docs.github.com/en/rest/activity/events) has bounded
history. Neither guarantees all watched events. A
[GraphQL](https://docs.github.com/en/graphql/overview/rate-limits-and-query-limits-for-the-graphql-api)
query could combine first pages but each connection still needs pagination,
costs points and would require mapping event identities again.

Use [conditional GET](https://docs.github.com/en/rest/using-the-rest-api/best-practices-for-using-the-rest-api)
with If-None-Match per exact URL and credential. Authenticated GitHub 304s
cost no primary quota. Prefer ETags alone because Last-Modified with
If-Modified-Since can miss same-second changes. On either forge, absent
validators or eviction cost a normal GET. Keep a bounded, volatile response
cache inside the transport. A 304 reuses only the corresponding body and
still runs the normal parser. Never persist raw responses or credentials.
Use [GitHub quota headers](https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api)
and [GitLab limits](https://docs.gitlab.com/administration/settings/user_and_ip_rate_limits/)
to pause requests to a host before exhaustion, respecting reset and Retry-After.

## Plan and acceptance

1. Revalidate pages within the existing scoped HTTPS transport. Test mixed
   responses, credential separation and shared quota pauses with fixtures.
2. Fingerprint the complete response sequence and carry closed/merged state
   through the connector. Store the fingerprint, interval and next deadline
   atomically with baseline or successful observation in SQLite v6.
3. Start open watches at 60 seconds. Double on unchanged reads to 3600.
   Reset to 60 on any change including reopen. Closed and merged always
   wait 3600. Resume starts a fresh baseline. Migrated rows start due.
   Failed reads never advance the schedule. Test boundaries and restart.
4. Check deadlines on the existing minute tick, keeping local delivery,
   receipt reconciliation, purging and wakes running even between reads.
   Check the route fixtures, migration and the local suite.

## Quota and cache bounds

The transport retains at most 2,048 pages and 32 MiB of bodies in memory.
A response marked no-store is never cached. The grant check still runs
before every GET, including conditional reads. A cache miss requires a 200.

Reserve 10% of the advertised quota, rounded down and clamped to 1–16
requests. With no advertised limit, reserve one request. A secondary
throttle with healthy primary quota follows Retry-After independently of
the primary reset. After a quota pause or a reported limit of 100 or less,
serialize complete reads on that API host for an hour past the pause or
last small-limit response. This lets a watch finish instead of spending a
whole window on first pages. A complete snapshot must fit within the
available window after the reserve and the existing 45-second bound.
A partial read commits no events and leaves the deadline unchanged.

Order reads by earliest deadline, rotating ties. Completed watches move
behind overdue ones. Without this ordering a quota that resets every
hour could repeatedly serve the same subset of watches.
