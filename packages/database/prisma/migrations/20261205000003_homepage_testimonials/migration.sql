CREATE TABLE school.homepage_testimonials (
    reflection_id UUID PRIMARY KEY REFERENCES academic.report_reflections(id) ON DELETE CASCADE ON UPDATE CASCADE,
    quote VARCHAR(500) NOT NULL CHECK (length(btrim(quote)) > 0),
    rating SMALLINT NOT NULL CHECK (rating BETWEEN 4 AND 5),
    status VARCHAR(12) NOT NULL DEFAULT 'pending'
        CHECK (status IN ('pending', 'published', 'declined', 'withdrawn')),
    consented_at TIMESTAMP(3) NOT NULL,
    changed_at TIMESTAMP(3) NOT NULL,
    published_at TIMESTAMP(3),
    CONSTRAINT homepage_testimonials_publication_check CHECK (
        (status = 'published') = (published_at IS NOT NULL)
    )
);

CREATE INDEX homepage_testimonials_queue_idx
    ON school.homepage_testimonials (status, changed_at, reflection_id);
CREATE INDEX homepage_testimonials_public_idx
    ON school.homepage_testimonials (status, published_at, reflection_id);

INSERT INTO auth.permissions (code, description, module) VALUES
    ('school.testimonial.moderate', 'Meninjau dan menayangkan testimoni orang tua di beranda', 'school')
ON CONFLICT (code) DO NOTHING;

INSERT INTO school.position_permissions (position_id, permission_id)
SELECT position.id, permission.id
FROM school.positions position
CROSS JOIN auth.permissions permission
WHERE position.code = 'WAKA_HUMAS' AND permission.code = 'school.testimonial.moderate'
ON CONFLICT DO NOTHING;
