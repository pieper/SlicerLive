#!/bin/zsh
# test/batch.sh <seeds> : the phantom variants, one summary block each
cd ${0:a:h}/..
P=/private/tmp/claude-501/s/599696981857/scratchpad/hardenv/venv/bin/python
i=0
for cfg in "n=200" "n=200 narrow=1" "n=200 caps=flat" "n=200 curved=0 caps=flat" "n=180 rscale=0.6 vox=0.5" "n=200 sigma=1.2 noise=40" "n=200 aniso=1.5" "n=200 gap=1.5 sigma=0.6" "n=160 vox=1.0 rscale=1.3" "n=200 flip=0"; do
  i=$((i+1)); echo "== $cfg"; $P test/phantom.py $1 ${=cfg} tag=_b$i 2>&1 | grep "FAIL\|extraction pass\|failed\|rror"
done
