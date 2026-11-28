# Separate Task orchestration from code-host delivery

Kitman is authoritative for Tasks and orchestration, while GitHub and GitLab are authoritative for repositories, branches, commits, ChangeRequests, provider reviews, checks, and merge state. The integration exchanges normalized delivery events and bounded provider operations but never copies Tasks into provider issues or continuously synchronizes Task fields with ChangeRequest content; this preserves clear ownership while still enabling two-way automation.
