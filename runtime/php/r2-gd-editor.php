<?php
/**
 * The GD editor for a site with no image service, for files on R2 (#4954).
 *
 * PHP 8.3 file_put_contents() returns true when the put to R2 fails, so core's GD editor reported a save that
 * did not happen. Core then made the missing file the attached file (-scaled, -rotated, an image edit). This
 * editor answers with core's own WP_Error instead. It deletes nothing: a put with no answer can have written
 * the object.
 *
 * Loaded by r2-uploads.php through the wp_image_editors filter.
 */

require_once ABSPATH . WPINC . '/class-wp-image-editor.php';
require_once ABSPATH . WPINC . '/class-wp-image-editor-gd.php';

class R2_Image_Editor_GD extends WP_Image_Editor_GD {
	protected function make_image( $filename, $callback, $arguments ) {
		$made = parent::make_image( $filename, $callback, $arguments );
		if ( $made && 0 === strpos( $filename, 'r2://' ) && R2_Uploads_Stream::refused( R2_Uploads_Stream::key( $filename ) ) ) {
			return false;
		}
		return $made;
	}
}
