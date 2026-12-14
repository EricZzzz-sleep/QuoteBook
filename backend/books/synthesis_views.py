"""Cross-text SynthesisCluster (Synthesis Cards) API with optimistic concurrency."""

from __future__ import annotations

import uuid

from django.db import transaction
from django.views.decorators.csrf import csrf_exempt

from .models import Capture, ManualQuote, SynthesisCluster
from .views import clean_text, json_body_or_error, json_response, options_response
from .writing_views import record_id, valid_inline_citation_item


VALID_RELATIONS = {"supports", "contrasts", "nuances", "theme"}


def _existing_quote_keys() -> set[str]:
    keys = {f"pdf:{book_id}:{cap_id}" for cap_id, book_id in Capture.objects.values_list("id", "book_id")}
    keys.update(f"manual:{qid}" for qid in ManualQuote.objects.values_list("id", flat=True))
    return keys


def serialize_cluster(cluster: SynthesisCluster, existing_keys: set[str] | None = None) -> dict:
    if existing_keys is None:
        existing_keys = _existing_quote_keys()
    items = []
    for raw in cluster.items if isinstance(cluster.items, list) else []:
        if not isinstance(raw, dict):
            continue
        qkey = str(raw.get("quoteKey") or "")
        snap = dict(raw.get("snapshot") or {})
        snap["missing"] = bool(qkey and qkey not in existing_keys)
        items.append({
            "quoteKey": qkey,
            "relation": raw.get("relation") or "theme",
            "snapshot": snap,
        })
    return {
        "id": str(cluster.id),
        "title": cluster.title,
        "claimNote": cluster.claim_note or "",
        "tags": cluster.tags if isinstance(cluster.tags, list) else [],
        "items": items,
        "revision": cluster.revision,
        "createdAt": cluster.created_at.isoformat(),
        "updatedAt": cluster.updated_at.isoformat(),
    }


def validate_cluster_items(raw_items):
    if not isinstance(raw_items, list) or not (2 <= len(raw_items) <= 5):
        return None, "A synthesis card must link between 2 and 5 passages."
    cleaned = []
    for item in raw_items:
        if not isinstance(item, dict):
            return None, "Each synthesis item must be an object."
        qkey = clean_text(item.get("quoteKey"), 200)
        relation = clean_text(item.get("relation") or "theme", 24).lower()
        snapshot = item.get("snapshot")
        if not qkey:
            return None, "Each synthesis item requires a quoteKey."
        if relation not in VALID_RELATIONS:
            return None, "relation must be supports, contrasts, nuances, or theme."
        if not isinstance(snapshot, dict) or not valid_inline_citation_item(snapshot):
            return None, "Invalid quote snapshot in synthesis item."
        cleaned.append({
            "quoteKey": qkey,
            "relation": relation,
            # `missing` is derived at read time; never persist a stale copy.
            "snapshot": {k: v for k, v in snapshot.items() if k != "missing"},
        })
    return cleaned, None


def cluster_fields(data: dict, require_all: bool = False):
    fields = {}
    if "title" in data or require_all:
        title = clean_text(data.get("title"), 160)
        if not title:
            return None, "Synthesis card title is required."
        fields["title"] = title
    if "claimNote" in data:
        fields["claim_note"] = clean_text(data.get("claimNote"), 10000)
    if "tags" in data:
        tags = data["tags"].split(",") if isinstance(data["tags"], str) else data["tags"]
        if not isinstance(tags, list):
            return None, "tags must be a list."
        fields["tags"] = list(dict.fromkeys(clean_text(t, 32) for t in tags if clean_text(t)))[:8]
    if "items" in data or require_all:
        items, err = validate_cluster_items(data.get("items"))
        if err:
            return None, err
        fields["items"] = items
    return fields, None


@csrf_exempt
def clusters_collection(request):
    if request.method == "OPTIONS":
        return options_response()
    if request.method == "GET":
        keys = _existing_quote_keys()
        return json_response({"clusters": [serialize_cluster(c, keys) for c in SynthesisCluster.objects.all()]})
    if request.method != "POST":
        return json_response({"error": "Method not allowed."}, status=405)

    data, err_resp = json_body_or_error(request)
    if err_resp:
        return err_resp

    fields, err = cluster_fields(data, require_all=True)
    if err:
        return json_response({"error": err}, status=400)

    identity = record_id(data.get("id", uuid.uuid4()))
    if identity is None:
        return json_response({"error": "Invalid cluster ID."}, status=400)

    with transaction.atomic():
        cluster, created = SynthesisCluster.objects.get_or_create(id=identity, defaults=fields)
    return json_response({"cluster": serialize_cluster(cluster)}, status=201 if created else 200)


@csrf_exempt
def cluster_detail(request, cluster_id):
    if request.method == "OPTIONS":
        return options_response()
    if request.method not in {"GET", "PATCH", "DELETE"}:
        return json_response({"error": "Method not allowed."}, status=405)

    identity = record_id(cluster_id)
    if identity is None:
        return json_response({"error": "Invalid cluster ID."}, status=400)

    with transaction.atomic():
        cluster = SynthesisCluster.objects.select_for_update().filter(id=identity).first()
        if cluster is None:
            return json_response({"error": "Synthesis card not found."}, status=404)
        if request.method == "GET":
            return json_response({"cluster": serialize_cluster(cluster)})
        if request.method == "DELETE":
            cluster.delete()
            return json_response({"deleted": True})

        data, err_resp = json_body_or_error(request)
        if err_resp:
            return err_resp
        if type(data.get("revision")) is not int or data["revision"] != cluster.revision:
            return json_response(
                {
                    "error": "This synthesis card changed elsewhere. Your local edits have been kept.",
                    "cluster": serialize_cluster(cluster),
                },
                status=409,
            )
        fields, err = cluster_fields(data, require_all=False)
        if err:
            return json_response({"error": err}, status=400)
        for k, v in fields.items():
            setattr(cluster, k, v)
        cluster.revision += 1
        cluster.save()
        return json_response({"cluster": serialize_cluster(cluster)})
