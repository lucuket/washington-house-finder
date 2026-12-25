# Production Dockerfile for Washington Home Search
FROM python:3.12-slim

# Set environment variables
ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    WHS_READ_ONLY=1 \
    PORT=8000 \
    HOST=0.0.0.0

WORKDIR /app

COPY requirements-server.txt ./
RUN pip install --no-cache-dir -r requirements-server.txt && pip check

# Keep private research, local environment files and test artifacts out of the image.
COPY app.py analytics.py build_data_js.py compact_data.py datastore.py models.py scraper_service.py snapshot_sync.py validate_data.py ./
COPY site.webmanifest home-180.png home-192.png home-512.png ./
COPY index.html theme.css styles.css tour.css favicon.svg cascades.svg previous-prices.js app.js tour.js data.js properties.json properties.compact.json ./
COPY vendor/ vendor/
COPY domain.js filters.js broadband.js storage.js media.js internet.js ./
COPY data/listing_events.json data/coverage.json data/fcc_wa_broadband_by_city.json data/ispmap_top_deals.json data/listing_snapshot.json data/
RUN python validate_data.py && python build_data_js.py --check \
    && useradd --create-home workstation && chown -R workstation:workstation /app
USER workstation

# Expose default HTTP port
EXPOSE 8000

# Start FastAPI application via uvicorn binding to $PORT and 0.0.0.0
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
    CMD python -c "import os,urllib.request; urllib.request.urlopen('http://127.0.0.1:'+os.environ['PORT']+'/api/health',timeout=4).close()"
CMD ["python", "app.py"]
