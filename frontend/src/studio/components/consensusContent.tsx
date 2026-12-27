/** The model comparison inside the content panel: a verdict on each row, the detail under it. */
import type { ConsensusReview } from '../useConsensusReview'
import { ConsensusHistory } from './ConsensusHistory'
import {
  ClusterChip,
  ClusterDetail,
  ConsensusOffer,
  ConsensusSummary,
  ModelOnlyClusters,
} from './ConsensusPane'

/** What `ContentPane` shows for the comparison; undefined when the page has none and it is off. */
export function consensusContent(review: ConsensusReview) {
  const { consensus, clusters, resolved, selected, actions } = review
  if (!review.on) {
    return consensus?.comparison
      ? {
          summary: (
            <ConsensusOffer
              page={consensus}
              resolved={resolved}
              onOpen={() => review.setOn(true)}
            />
          ),
          row: () => null,
          footer: null,
        }
      : undefined
  }
  return {
    summary: (
      <ConsensusSummary
        page={consensus}
        loading={review.loading}
        view={review.view}
        onView={review.setView}
        onClose={() => review.setOn(false)}
        actions={actions}
      />
    ),
    row: (rowId: string) => {
      const cluster = review.clusterOfRow(rowId)
      if (!consensus || !cluster) return null
      const isSelected = selected === cluster.id
      const isResolved = resolved.has(cluster.id)
      return {
        chip: (
          <ClusterChip
            cluster={cluster}
            page={consensus}
            resolved={isResolved}
            selected={isSelected}
            onSelect={() => review.select(cluster.id)}
          />
        ),
        detail:
          isSelected && review.isFirstRow(cluster, rowId) ? (
            <ClusterDetail
              cluster={cluster}
              page={consensus}
              mine={review.mineOf(cluster.id)}
              resolved={isResolved}
              actions={actions}
            />
          ) : null,
      }
    },
    footer: consensus && (
      <>
        <ModelOnlyClusters
          page={consensus}
          clusters={clusters.filter((c) => review.mineOf(c.id).length === 0)}
          selected={selected}
          onSelect={review.select}
          actions={actions}
        />
        {consensus.run_id != null && (
          <ConsensusHistory
            items={review.decisions}
            canEdit={actions.canEdit}
            onRevert={review.revert}
            onComment={review.comment}
          />
        )}
      </>
    ),
  }
}
