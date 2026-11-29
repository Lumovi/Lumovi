- **A Deployment's findings during a rollout**: the ReplicaSet a rollout is scaling down still
  runs Pods, but its reports didn't count in the Findings column, nor list under **Objects that
  point here**, once it was set to none. They now count until its last Pod is gone.
