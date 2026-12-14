import uuid

from django.db import models


SOURCE_COLORS = ("cover-teal", "cover-gold", "cover-coral", "cover-plum", "cover-slate")


def default_capture_id():
    return str(uuid.uuid4())


class Book(models.Model):
    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    title = models.CharField(max_length=160)
    author = models.CharField(max_length=120, blank=True)
    file_name = models.CharField(max_length=255, blank=True)
    file_size = models.PositiveBigIntegerField(default=0)
    file_type = models.CharField(max_length=120, default="application/pdf")
    pdf = models.FileField(upload_to="pdfs/", blank=True, null=True)
    total_pages = models.PositiveIntegerField(default=1)
    current_page = models.PositiveIntegerField(default=1)
    cover = models.CharField(max_length=12, default="PDF")
    cover_image = models.TextField(blank=True)
    color = models.CharField(max_length=40, default="cover-teal")
    # Optional bibliographic metadata for APA/MLA/Chicago/BibTeX citations
    year = models.CharField(max_length=16, blank=True, default="")
    publisher = models.CharField(max_length=160, blank=True, default="")
    place = models.CharField(max_length=120, blank=True, default="")
    edition = models.CharField(max_length=64, blank=True, default="")
    translator = models.CharField(max_length=120, blank=True, default="")
    container_title = models.CharField(max_length=160, blank=True, default="")
    url = models.CharField(max_length=500, blank=True, default="")
    doi = models.CharField(max_length=120, blank=True, default="")
    # Legacy JSON notes retained for one release cycle alongside the Capture table
    notes = models.JSONField(default=list)
    vocabulary = models.JSONField(default=list)
    summaries = models.JSONField(default=list)
    last_read_at = models.DateTimeField(null=True, blank=True)
    reading_dates = models.JSONField(default=list)
    reading_activity = models.JSONField(default=list)
    uploaded_at = models.DateTimeField(auto_now_add=True)
    updated_at = models.DateTimeField(auto_now=True)

    class Meta:
        ordering = ["-updated_at"]

    def __str__(self):
        return self.title


class Capture(models.Model):
    id = models.CharField(primary_key=True, max_length=64, default=default_capture_id)
    book = models.ForeignKey(Book, on_delete=models.CASCADE, related_name="captures")
    quote = models.TextField()
    note = models.TextField(blank=True, default="")
    tags = models.JSONField(default=list)
    page = models.PositiveIntegerField(default=1)
    status = models.CharField(max_length=24, default="new")
    review_count = models.PositiveIntegerField(default=0)
    last_reviewed_at = models.CharField(max_length=64, blank=True, default="")
    mastered_at = models.CharField(max_length=64, blank=True, default="")
    anchor = models.JSONField(null=True, blank=True)
    position = models.IntegerField(default=0)
    created_at = models.CharField(max_length=64, blank=True, default="")
    updated_at = models.CharField(max_length=64, blank=True, default="")

    class Meta:
        ordering = ["position", "-created_at"]

    def to_dict(self):
        data = {
            "id": str(self.id),
            "quote": self.quote,
            "note": self.note,
            "tags": self.tags if isinstance(self.tags, list) else [],
            "page": self.page,
            "status": self.status or "new",
            "reviewCount": int(self.review_count or 0),
            "lastReviewedAt": self.last_reviewed_at or "",
            "masteredAt": self.mastered_at or "",
            "createdAt": self.created_at or "",
        }
        if self.updated_at:
            data["updatedAt"] = self.updated_at
        if self.anchor is not None:
            data["anchor"] = self.anchor
        return data


class Source(models.Model):
    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    title = models.CharField(max_length=160)
    author = models.CharField(max_length=120, blank=True, default="")
    color = models.CharField(max_length=40, default="cover-teal")
    year = models.CharField(max_length=16, blank=True, default="")
    publisher = models.CharField(max_length=160, blank=True, default="")
    place = models.CharField(max_length=120, blank=True, default="")
    edition = models.CharField(max_length=64, blank=True, default="")
    translator = models.CharField(max_length=120, blank=True, default="")
    container_title = models.CharField(max_length=160, blank=True, default="")
    url = models.CharField(max_length=500, blank=True, default="")
    doi = models.CharField(max_length=120, blank=True, default="")
    created_at = models.DateTimeField(auto_now_add=True)
    updated_at = models.DateTimeField(auto_now=True)

    class Meta:
        ordering = ["title", "author"]

    def __str__(self):
        return self.title


class WritingDocument(models.Model):
    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    title = models.CharField(max_length=160, default="Untitled document")
    content = models.JSONField(default=dict)
    schema_version = models.PositiveIntegerField(default=1)
    revision = models.PositiveIntegerField(default=1)
    created_at = models.DateTimeField(auto_now_add=True)
    updated_at = models.DateTimeField(auto_now=True)

    class Meta:
        ordering = ["-updated_at"]


class ManualQuote(models.Model):
    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    source = models.ForeignKey(Source, null=True, blank=True, on_delete=models.SET_NULL, related_name="quotes")
    quote = models.TextField()
    note = models.TextField(blank=True)
    tags = models.JSONField(default=list)
    source_title = models.CharField(max_length=160, blank=True)
    author = models.CharField(max_length=120, blank=True)
    page = models.PositiveIntegerField(null=True, blank=True)
    created_at = models.DateTimeField(auto_now_add=True)
    updated_at = models.DateTimeField(auto_now=True)

    class Meta:
        ordering = ["-updated_at"]


class SynthesisCluster(models.Model):
    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    title = models.CharField(max_length=160)
    claim_note = models.TextField(blank=True, default="")
    tags = models.JSONField(default=list)
    items = models.JSONField(default=list)
    revision = models.PositiveIntegerField(default=1)
    created_at = models.DateTimeField(auto_now_add=True)
    updated_at = models.DateTimeField(auto_now=True)

    class Meta:
        ordering = ["-updated_at"]

    def __str__(self):
        return self.title
