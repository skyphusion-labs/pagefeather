<?php
/**
 * WordPress image editor for Bunny Storage uploads. The Edge Script invokes
 * Optimizer and writes the output bytes to Storage.
 */

require_once __DIR__ . '/cf-images-editor.php';

class Pagefeather_Bunny_Images_Editor extends CF_Images_Editor {
	public static function test( $args = array() ) {
		return defined( 'PAGEFEATHER_BUNNY_IMAGES' ) && PAGEFEATHER_BUNNY_IMAGES
			&& ( ! isset( $args['path'] ) || 0 === strpos( $args['path'], 'r2://' ) );
	}

	public static function supports_mime_type( $mime_type ) {
		return in_array( $mime_type, array( 'image/jpeg', 'image/png', 'image/webp', 'image/gif' ), true );
	}

	public function load() {
		if ( $this->key ) {
			return true;
		}
		if ( ! $this->test( array( 'path' => $this->file ) ) ) {
			return new WP_Error( 'error_loading_image', __( 'The Bunny editor needs an upload in object storage.' ) );
		}
		$info = wp_getimagesize( $this->file );
		if ( ! $info || empty( $info['mime'] ) || ! self::supports_mime_type( $info['mime'] ) ) {
			return new WP_Error( 'invalid_image', __( 'The Bunny editor could not read a supported image.' ) );
		}
		$this->key       = R2_Uploads_Stream::key( $this->file );
		$this->mime_type = $info['mime'];
		$this->update_size( $info[0], $info[1] );
		return $this->set_quality();
	}

	public function maybe_exif_rotate() {
		// Use WordPress's orientation handling for this provider.
		return WP_Image_Editor::maybe_exif_rotate();
	}

	protected function render( $dest_key, $mime, $return_body ) {
		if ( ! self::supports_mime_type( $mime ) ) {
			return false;
		}
		$job = array(
			'op'           => 'bunnyImage',
			'src'          => $this->key,
			'sourceFormat' => $this->mime_type,
			'ops'          => $this->ops,
			'format'       => $mime,
			'width'        => (int) $this->size['width'],
			'height'       => (int) $this->size['height'],
			'body'         => $return_body,
		);
		if ( $dest_key ) {
			$job['dest'] = $dest_key;
		}
		if ( in_array( $mime, array( 'image/jpeg', 'image/webp' ), true ) ) {
			$job['quality'] = $this->get_quality();
		}
		return R2_Uploads_Stream::call( $job );
	}

	public function make_subsize( $size_data ) {
		if ( empty( $size_data['width'] ) && empty( $size_data['height'] ) ) {
			return new WP_Error( 'image_subsize_create_error', __( 'Cannot resize the image. Both width and height are not set.' ) );
		}
		$ops  = $this->ops;
		$size = $this->size;
		try {
			$result = $this->resize( $size_data['width'] ?? 0, $size_data['height'] ?? 0, $size_data['crop'] ?? false );
			if ( is_wp_error( $result ) ) {
				return $result;
			}
			$saved = $this->save();
			if ( ! is_wp_error( $saved ) ) {
				unset( $saved['path'] );
			}
			return $saved;
		} finally {
			$this->ops  = $ops;
			$this->size = $size;
		}
	}
}
