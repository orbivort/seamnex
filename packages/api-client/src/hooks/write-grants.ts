import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { z } from 'zod';
import {
  WriteGrantSchema,
  WriteGrantStateSchema,
  type WriteGrantCreateRequest,
} from '@seamnex/domain';
import { request } from '../http';
import { queryKeys } from '../query-keys';

const WriteGrantListSchema = z.array(WriteGrantStateSchema);

/**
 * ADR-BE-45 — the grants on one deployment.
 *
 * The list is server-computed on purpose: `digestCurrent` is the comparison between the stored digest
 * and the catalogue's **current** write descriptor, and recomputing it in the browser would be a
 * second canonical form — exactly how a grant silently stops matching.
 */
export function useWriteGrants(instanceId: string) {
  return useQuery({
    queryKey: queryKeys.writeGrants(instanceId),
    queryFn: ({ signal }) =>
      request(`/instances/${instanceId}/write-grants`, {
        schema: WriteGrantListSchema,
        signal,
      }),
    enabled: instanceId.length > 0,
  });
}

/**
 * Taking a grant changes what the registry publishes (`writeMode`, `operations[].writable`), so both
 * caches are invalidated with it; otherwise the workflow picker kept showing the previous verdict.
 */
export function useCreateWriteGrant(instanceId: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (input: WriteGrantCreateRequest) =>
      request(`/instances/${instanceId}/write-grants`, {
        schema: WriteGrantSchema,
        method: 'POST',
        body: input,
      }),
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: queryKeys.writeGrants(instanceId) });
      void client.invalidateQueries({ queryKey: queryKeys.registry });
      void client.invalidateQueries({ queryKey: queryKeys.audit });
    },
  });
}

export function useRevokeWriteGrant(instanceId: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (operation: string) =>
      request(`/instances/${instanceId}/write-grants/${encodeURIComponent(operation)}`, {
        method: 'DELETE',
      }),
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: queryKeys.writeGrants(instanceId) });
      void client.invalidateQueries({ queryKey: queryKeys.registry });
      void client.invalidateQueries({ queryKey: queryKeys.audit });
    },
  });
}
