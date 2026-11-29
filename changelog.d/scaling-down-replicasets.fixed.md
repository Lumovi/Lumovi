- **A Deployment's findings during a rollout**: the ReplicaSet a rollout is scaling down still
  runs Pods, but its reports dropped out of the Findings column, and out of **Objects that point
  here**, as soon as it was set to run none. They now count for as long as the cluster still
  counts Pods for it.
